/**
 * 云端声明自己支持的功能（需求附件评论文件与优先级；agent_kinds_v2 = 讨论里可以共享 Codex 以外的 Agent；
 * ai_collab_v1 = 需求共享对象、项目 AI 规范、协作记录；external_board_v1 = 项目外部看板配置与外部条目；
 * ops_accounts_v1 = 团队运维账号：登记、分配、取凭据、使用记录；
 * project_playbook_v1 = 项目的工作方式档位，以及外部看板里由团队指定哪几列算结束；
 * session_shares_v1 = 讨论里共享本机会话与 @ 会话，以及按 ID 取单条讨论消息；
 * room_share_cards_v1 = 讨论里的会话分享卡片（发布、取全文、撤回）；
 * project_invitations_v1 = 项目的站内邀请与邀请链接、`GET /v2/users` 的搜索与分页；
 * account_security_v1 = 登录 / 注册限频、改密码（改后其它设备的登录失效））。
 * 客户端据此显示或隐藏对应入口，不靠比较版本号；较早的服务端不返回 `features`，按「都不支持」处理。
 */
export const CLOUD_FEATURES = [
  "requirement_priority",
  "comment_files",
  "agent_kinds_v2",
  "ai_collab_v1",
  "external_board_v1",
  "ops_accounts_v1",
  "project_playbook_v1",
  "session_shares_v1",
  "room_share_cards_v1",
  "project_invitations_v1",
  "account_security_v1",
] as const;

export type CloudFeature = (typeof CLOUD_FEATURES)[number];

export interface RequirementsHealthDto {
  service: "suduo-requirements-service";
  status: "ok";
  /** 产品版本（与 cloud/package.json 一致）。较早的服务端不返回这一项。 */
  version?: string;
  /** 支持的功能，见 `CLOUD_FEATURES`。较早的服务端不返回这一项。 */
  features?: CloudFeature[];
  database: {
    status: "ok";
    schemaVersion: string;
  };
  uptimeMs: number;
}
