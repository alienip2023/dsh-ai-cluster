/** 默认 upgrade 路径：与 node/transport.js 的 direct 分支一致，改动会同时打穿两边。 */
export const NODE_UPGRADE_PATH = '/api/remote-agent/node'

/** 只读健康检查：给部署脚本与验证用，不暴露任何凭证。 */
export const HEALTH_PATH = '/api/remote-agent/healthz'
