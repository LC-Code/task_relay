import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import { getAgentByTokenHash } from '../db/repositories.js';
import { decryptAgentToken, hashAgentToken } from '../auth/tokens.js';

const AGENT_BEARER = /^Bearer (tr_[A-Za-z0-9_-]+)$/;

/**
 * 安装产物分发（Agent 接入下发链路）：脚本 + agent 源码 tarball + systemd 模板打包在镜像内。
 * 鉴权用 agent token（tr_xxx，安装时已在用户手中）：源码/脚本仅对持有效 Key 者开放；
 * 用户 JWT 不允许（目标机没有用户会话）。INSTALLER_DIR 缺省 /opt/installer（测试可注入 fixture）。
 */
export async function installRoutes(app: FastifyInstance): Promise<void> {
  const preAgent = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const m = AGENT_BEARER.exec(req.headers.authorization ?? '');
    const db = req.server.db as Database.Database;
    if (!m || !getAgentByTokenHash(db, hashAgentToken(m[1]))) {
      await reply.code(401).send({ error: 'unauthorized' });
    }
  };

  const serve = (file: string, type: string) => async (_req: FastifyRequest, reply: FastifyReply) => {
    const path = join(process.env.INSTALLER_DIR ?? '/opt/installer', file);
    if (!existsSync(path)) return reply.code(503).send({ error: 'installer_not_available' });
    return reply.type(type).send(readFileSync(path));
  };

  app.get('/install.mjs', { preHandler: preAgent }, serve('agent-install.mjs', 'text/javascript'));
  // 机器级 Manager 安装器分发（T-131/T-134；Linux systemd user unit 形态）：
  // 目标机会话凭 Agent Key curl 自装，与 install.mjs 同鉴权语义
  app.get('/install/manager-install.sh', { preHandler: preAgent }, serve('manager-install.sh', 'text/x-shellscript'));
  app.get('/install/agent-src.tgz', { preHandler: preAgent }, serve('agent-src.tgz', 'application/gzip'));
  // 校验和分发（docs/agent-upgrade.md §10）：安装器 --upgrade 下载 tarball 后 sha256 校验
  app.get('/install/agent-src.sha256', { preHandler: preAgent }, serve('agent-src.tgz.sha256', 'text/plain'));

  // 安装器 src 模式拉取中枢侧 agent 配置（安装即生成 config/env/settings；env/settings 解密下发）
  app.get('/api/agent/install-config', { preHandler: preAgent }, async (req, reply) => {
    const db = req.server.db as Database.Database;
    const m = AGENT_BEARER.exec(req.headers.authorization ?? '');
    const agent = m ? getAgentByTokenHash(db, hashAgentToken(m[1])) : null;
    if (!agent) return reply.code(401).send({ error: 'unauthorized' });
    let blob: { env?: Record<string, string>; settings?: Record<string, unknown> } = {};
    if (agent.install_config_enc) {
      const plain = decryptAgentToken(req.server.jwtSecret as string, agent.install_config_enc);
      if (plain) {
        try {
          blob = JSON.parse(plain) as typeof blob;
        } catch {
          /* 损坏 blob 视同空 */
        }
      }
    }
    return {
      project_id: agent.project_id,
      workdir: agent.workdir,
      permission_mode: agent.permission_mode,
      ...(blob.env ? { env: blob.env } : {}),
      ...(blob.settings ? { settings: blob.settings } : {}),
    };
  });
}