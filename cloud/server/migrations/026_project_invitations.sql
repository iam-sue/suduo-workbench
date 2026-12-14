-- 项目邀请（需求 suduo-project-invitations-001，技术设计第二节）：
-- 站内邀请（project_invitations）与邀请链接（project_invite_links），以及成员表的加入方式（join_method / invite_link_id）。
-- 一致性（ADR-0004）：部分唯一索引用于重复邀请合并与同项目单有效链接，不作为拒绝式守卫；
-- 不包含 users.token_version（另由 027 迁移负责）。

-- 站内邀请。一人在一个项目里最多一条待接受的（部分唯一索引用于合并，不用于报冲突）。
CREATE TABLE project_invitations (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  invitee_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  role varchar(16) NOT NULL CHECK (role IN ('admin', 'member')),
  invited_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status varchar(16) NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  responded_at timestamptz NULL
);

CREATE UNIQUE INDEX project_invitations_pending_uq
  ON project_invitations (project_id, invitee_id)
  WHERE status = 'pending';

CREATE INDEX project_invitations_invitee_idx
  ON project_invitations (invitee_id, status);

CREATE INDEX project_invitations_project_idx
  ON project_invitations (project_id, updated_at DESC, id DESC);

-- 邀请链接。一个项目同时最多一个有效链接。
CREATE TABLE project_invite_links (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  code varchar(64) NOT NULL UNIQUE,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz NULL,
  revoked_by uuid NULL REFERENCES users(id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX project_invite_links_active_uq
  ON project_invite_links (project_id)
  WHERE revoked_at IS NULL;

-- 加入方式（成员名单显示「接受了谁的邀请 / 通过邀请链接加入」）。现有行自动回填为 direct。
ALTER TABLE project_members
  ADD COLUMN join_method varchar(16) NOT NULL DEFAULT 'direct'
    CHECK (join_method IN ('direct', 'invitation', 'link')),
  ADD COLUMN invite_link_id uuid NULL REFERENCES project_invite_links(id) ON DELETE RESTRICT;

CREATE INDEX project_members_invite_link_idx
  ON project_members (invite_link_id)
  WHERE invite_link_id IS NOT NULL;

-- ───────────────────────────── 审计 ─────────────────────────────

-- 站内邀请与邀请链接的变动写进项目活动：只属于项目，不属于需求或外部条目。
ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_resource_type_fixed;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_resource_type_fixed CHECK (
    resource_type IN (
      'project', 'requirement', 'comment', 'attachment', 'artifact_version', 'room', 'agent_share', 'session_share',
      'room_share_card', 'shared_item', 'ai_rules', 'external_board', 'external_item', 'change_proposal',
      'project_member', 'ops_account', 'project_invitation', 'project_invite_link'
    )
  );

ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_requirement_scope;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_requirement_scope CHECK (
    (resource_type IN ('project', 'ai_rules') AND requirement_id IS NULL)
    OR (
      resource_type IN ('external_board', 'project_member', 'ops_account', 'project_invitation', 'project_invite_link')
      AND requirement_id IS NULL
      AND external_item_id IS NULL
    )
    OR (resource_type IN ('external_item', 'change_proposal') AND requirement_id IS NULL AND external_item_id IS NOT NULL)
    OR resource_type IN ('room', 'agent_share', 'session_share', 'room_share_card')
    OR (resource_type = 'shared_item' AND num_nonnulls(requirement_id, external_item_id) = 1)
    OR (
      resource_type NOT IN (
        'project', 'ai_rules', 'external_board', 'project_member', 'ops_account', 'project_invitation',
        'project_invite_link', 'external_item', 'change_proposal', 'room', 'agent_share', 'session_share',
        'room_share_card', 'shared_item'
      )
      AND requirement_id IS NOT NULL
    )
  );
