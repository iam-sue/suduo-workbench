export interface RegisterRequest {
  loginName: string;
  displayName: string;
  password: string;
}

export interface LoginRequest {
  loginName: string;
  password: string;
}

export interface UserSummaryDto {
  id: string;
  displayName: string;
}

export interface CurrentUserDto extends UserSummaryDto {
  loginName: string;
  createdAt: string;
}

export interface AuthSessionDto {
  accessToken: string;
  tokenType: "Bearer";
  expiresAt: string;
  user: CurrentUserDto;
}

/**
 * `GET /v2/users` 的一项：带登录名，「添加成员」按显示名或登录名搜索（项目成员与角色 4.1、K7）。
 * 只用在全站用户列表上；别处的人员摘要（负责人、创建人、操作人、作者等）仍是 `UserSummaryDto`，不带登录名。
 */
export interface UserListItemDto extends UserSummaryDto {
  loginName: string;
}

/** `GET /v2/users`：全部已注册的用户，按显示名排序；供「添加成员」搜索（负责人、拉人的候选改用项目成员，K7）。 */
export interface ListUsersResponse {
  items: UserListItemDto[];
  /** 带 q / limit / cursor 搜索分页时的下一页游标（项目邀请）；旧行为为 null，较早的云端不返回。 */
  nextCursor?: string | null;
}
