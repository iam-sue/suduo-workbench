import { randomUUID } from "node:crypto";
import type { CurrentUserDto } from "@suduo/cloud-contracts";
import type { Database, QueryExecutor } from "./database.js";

interface UserRow {
  id: string;
  login_name: string;
  display_name: string;
  password_hash: string;
  token_version: number;
  created_at: Date;
}

/** 内部用户记录（带令牌版本，供签发 JWT；CurrentUserDto 本身不暴露 tokenVersion）。 */
export interface UserWithTokenVersion {
  user: CurrentUserDto;
  tokenVersion: number;
}

export interface AuthUserRecord extends UserWithTokenVersion {
  passwordHash: string;
}

export class UserRepository {
  constructor(private readonly database: Database) {}

  async create(input: {
    loginName: string;
    displayName: string;
    passwordHash: string;
  }): Promise<UserWithTokenVersion> {
    const result = await this.database.query<UserRow>(
      `
        INSERT INTO users (id, login_name, display_name, password_hash)
        VALUES ($1, $2, $3, $4)
        RETURNING id, login_name, display_name, password_hash, token_version, created_at
      `,
      [randomUUID(), input.loginName, input.displayName, input.passwordHash],
    );
    return mapUserWithTokenVersion(requiredRow(result.rows[0]));
  }

  async findForAuthentication(loginName: string): Promise<AuthUserRecord | null> {
    const result = await this.database.query<UserRow>(
      `
        SELECT id, login_name, display_name, password_hash, token_version, created_at
        FROM users
        WHERE login_name = $1
      `,
      [loginName],
    );
    const row = result.rows[0];
    return row === undefined ? null : mapAuthRecord(row);
  }

  async findForAuthenticationById(id: string): Promise<AuthUserRecord | null> {
    const result = await this.database.query<UserRow>(
      `
        SELECT id, login_name, display_name, password_hash, token_version, created_at
        FROM users
        WHERE id = $1
      `,
      [id],
    );
    const row = result.rows[0];
    return row === undefined ? null : mapAuthRecord(row);
  }

  async findById(id: string, executor: QueryExecutor = this.database): Promise<CurrentUserDto | null> {
    const record = await this.findWithTokenVersionById(id, executor);
    return record === null ? null : record.user;
  }

  async findWithTokenVersionById(
    id: string,
    executor: QueryExecutor = this.database,
  ): Promise<UserWithTokenVersion | null> {
    const result = await executor.query<UserRow>(
      `
        SELECT id, login_name, display_name, password_hash, token_version, created_at
        FROM users
        WHERE id = $1
      `,
      [id],
    );
    const row = result.rows[0];
    return row === undefined ? null : mapUserWithTokenVersion(row);
  }

  /** 按主键读取用户当前令牌版本（供令牌版本缓存未命中时查询）。 */
  async findTokenVersion(id: string): Promise<number | null> {
    const result = await this.database.query<{ token_version: number }>(
      `
        SELECT token_version
        FROM users
        WHERE id = $1
      `,
      [id],
    );
    return result.rows[0]?.token_version ?? null;
  }

  /** 更新密码哈希并将令牌版本加 1（原子更新，令其它设备的旧令牌失效）。 */
  async updatePassword(id: string, passwordHash: string): Promise<UserWithTokenVersion | null> {
    const result = await this.database.query<UserRow>(
      `
        UPDATE users
        SET password_hash = $2, token_version = token_version + 1
        WHERE id = $1
        RETURNING id, login_name, display_name, password_hash, token_version, created_at
      `,
      [id, passwordHash],
    );
    const row = result.rows[0];
    return row === undefined ? null : mapUserWithTokenVersion(row);
  }
}

function mapUser(row: UserRow): CurrentUserDto {
  return {
    id: row.id,
    loginName: row.login_name,
    displayName: row.display_name,
    createdAt: row.created_at.toISOString(),
  };
}

function mapUserWithTokenVersion(row: UserRow): UserWithTokenVersion {
  return {
    user: mapUser(row),
    tokenVersion: row.token_version,
  };
}

function mapAuthRecord(row: UserRow): AuthUserRecord {
  return {
    ...mapUserWithTokenVersion(row),
    passwordHash: row.password_hash,
  };
}

function requiredRow<T>(row: T | undefined): T {
  if (row === undefined) throw new Error("Database write returned no row");
  return row;
}
