-- 令牌版本（项目邀请与公网开放基本防护，需求 R10、技术设计 T6）：改密码时加 1，令其它设备的旧令牌失效。
ALTER TABLE users ADD COLUMN token_version integer NOT NULL DEFAULT 0;
