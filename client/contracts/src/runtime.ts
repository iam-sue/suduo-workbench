import type { RuntimeApprovalMode } from "./config.js";
import type {
  JsonValue,
  RuntimeEventDraft,
  ThreadRef,
  TurnRef,
} from "./events.js";

export interface RuntimeSecurityPolicy {
  approvalPolicy: "untrusted" | "on-request" | "never";
  approvalsReviewer: "user";
  sandbox: {
    mode: "read-only" | "workspace-write" | "danger-full-access";
    networkAccess: boolean;
  };
}

export type RuntimeInput =
  | { type: "text"; text: string }
  | { type: "local-image"; path: string; detail?: "low" | "high" }
  | {
      type: "local-file";
      path: string;
      relativePath: string;
      fileName: string;
      mediaType: string;
      size: number;
    }
  | { type: "image-url"; url: string; detail?: "low" | "high" }
  | { type: "skill"; name: string; path: string };

export interface StartThreadBase {
  sessionId: string;
  projectRoot: string;
  workspaceRoots: string[];
  /** 会话的审批档；各适配器换算成自己的机制（Codex 见 `RUNTIME_APPROVAL_MODE_POLICIES`）。 */
  approvalMode: RuntimeApprovalMode;
  /**
   * 讨论里的任务（房间任务，ADR-0026 第 1 条）：读不到 SuDuo 数据目录。各适配器按自己的机制做——Codex 用 SuDuo 的权限配置
   * （整盘可读、数据目录拒读、可联网），Claude 拒读整个数据目录，OpenCode 禁止访问项目以外的目录。只读评审、委派等别的只读会话不带。
   * 不传 = 不是房间任务。
   */
  roomTask?: boolean;
  /** 附加给模型的系统级指令（如需求会话的需求卡）；runtime 负责与自身指令合并。 */
  developerInstructions?: string;
  /**
   * 挂到线程上的客户端自定义工具（Codex `dynamicTools`，ADR-0008）。只在新建线程时下发；
   * 续接线程时 Codex 从线程记录里恢复，runtime 忽略此字段。ADR-0015 起只给老线程与不支持
   * SuDuo 工具服务的运行时用；支持的运行时改用 `toolServer`。
   */
  dynamicTools?: RuntimeToolSpec[];
  /**
   * SuDuo 本机 MCP 工具服务（ADR-0015）：地址与这个会话的令牌。新建与续接都要带（令牌每次重签）；
   * 运行时按自己的通道注入（Codex 线程配置覆盖、Claude mcpServers、ACP session/new）。
   */
  toolServer?: RuntimeToolServer;
  /**
   * 续接时：这个会话以前有过消息，Agent 自己的会话记录应当还在。记录不在了（被清理、项目目录变了）时
   * 运行时据此告诉用户之前的上下文 Agent 看不到了。新建线程不传。
   */
  hasHistory?: boolean;
  /**
   * SuDuo 托管的 Skills（能力层 C1-3，技术设计 D-T14）：建线程、续接都带（每次按当时的能力库与项目启用重新组装）。
   * 运行时按自己的通道挂：Codex 登记能力库根目录 + 按 SKILL.md 路径关掉本会话没启用的；Claude 生成本地插件目录；
   * ACP 不认（降级为 SuDuo 工具 skill_list / skill_read，由监督器挂）。不传 = 不管（测试与老调用方）。
   */
  skills?: RuntimeSkillMount;
}

/** 能力库里的一个 Skill（能力层 C1-3）。 */
export interface RuntimeManagedSkill {
  /** 能力编号。 */
  id: string;
  /** 能力库里的目录名（= 能力名；SKILL.md 同名时带了序号）。 */
  name: string;
  /** SKILL.md frontmatter 里的 name。 */
  skillName: string;
  description: string;
  /** 安装目录（绝对路径，里面有 SKILL.md）。 */
  dir: string;
}

/** 这次建线程 / 续接时挂的 SuDuo 托管 Skills。 */
export interface RuntimeSkillMount {
  /** 能力库的 Skill 根目录（`<数据目录>/capabilities/skills`）。 */
  root: string;
  /** 本会话启用的（本项目没单独关掉的；房间会话为空，R7）。 */
  enabled: RuntimeManagedSkill[];
  /** 能力库里本会话没启用的：根目录是 Codex 的连接级登记，它们也在里面，要按线程逐个关掉。 */
  disabled: RuntimeManagedSkill[];
}

/** SuDuo 本机 MCP 工具服务的连接信息（ADR-0015）。 */
export interface RuntimeToolServer {
  /** 如 http://127.0.0.1:8787/mcp；只听 127.0.0.1。 */
  url: string;
  /** 这个会话的令牌（Authorization: Bearer）；只在内存里，每次建线程或续接重签。 */
  token: string;
  /** 给 Agent 配的工具超时（秒）：写工具会挂起等用户确认，服务端在它到达前转草稿。 */
  toolTimeoutSec: number;
  /**
   * 令牌授予这个会话的工具（MCP 名，不带 suduo_ 前缀）。运行时据此认出「这是 SuDuo 自己、且这个会话有权用的
   * 工具」（例如 ACP 只读档放行 SuDuo 的读工具）；不传时运行时不做这种放行。
   */
  tools?: string[];
}

/** 客户端自定义工具的声明（对应 Codex `DynamicToolSpec` 的 function 形态）。 */
export interface RuntimeToolSpec {
  name: string;
  description: string;
  inputSchema: JsonValue;
}

/** 工具调用的回包内容（对应 Codex `DynamicToolCallOutputContentItem`）。 */
export type RuntimeToolOutputItem =
  | { type: "inputText"; text: string }
  | { type: "inputImage"; imageUrl: string };

export interface RespondToolCallInput {
  /** runtime 在 `tool.call-requested` 事件里给出的调用引用。 */
  callRef: string;
  success: boolean;
  contentItems: RuntimeToolOutputItem[];
}

/** `tool.call-requested` 事件的载荷。 */
export interface RuntimeToolCallRequest {
  callRef: string;
  connectionId: string;
  requestId: string;
  callId: string;
  turnId: string | null;
  tool: string;
  arguments: JsonValue;
}

export type StartThreadInput =
  | (StartThreadBase & {
      mode: "create";
    })
  | (StartThreadBase & {
      mode: "resume";
      threadRef: ThreadRef;
    });

export interface RuntimeThread {
  threadRef: ThreadRef;
  role: string;
  metadata: JsonValue;
}

export interface StartThreadResult {
  primaryThread: RuntimeThread;
  threads: RuntimeThread[];
}

export interface StartTurnInput {
  sessionId: string;
  threadRef: ThreadRef;
  clientTurnId: string;
  input: RuntimeInput[];
  projectRoot: string;
  workspaceRoots: string[];
  /** 每回合显式下发的审批档。 */
  approvalMode: RuntimeApprovalMode;
  /** 房间任务（ADR-0026）：同 `StartThreadBase.roomTask`，Codex 每回合据此下发权限配置而不是沙箱策略。 */
  roomTask?: boolean;
  /**
   * 会话级模型。undefined = 调用方不管理（不下发，保持旧行为）；null = 跟随全局默认；
   * 字符串 = 显式指定。Codex 的回合覆盖对「本回合及后续回合」粘性生效，
   * runtime 负责记住每个线程上次下发的值，改回跟随默认时显式下发默认值。
   */
  model?: string | null;
  /** 会话级推理强度，语义同 model。 */
  reasoningEffort?: string | null;
  /**
   * 这条消息可以并进正在跑的回合（人在回合进行中直接发的、不要求单独成轮）。Claude 运行时据此把消息立刻交给 Claude，
   * 由它决定并入当前回合还是接着作为下一轮；Codex 本来就并入，ACP 一次只跑一个，都不读它。
   */
  mayJoinRunningTurn?: boolean;
}

export interface StartTurnResult {
  turnRef: TurnRef;
  acceptedAt: number;
}

export type ApprovalDecision =
  | "accept"
  /** 批准，且本会话同类请求不再询问（codex 会话级审批缓存）。 */
  | "acceptForSession"
  /** 批准，且以后都不再询问（由 Agent 自己记住，如 ACP 的 allow_always；可能改动 Agent 的持久规则）。 */
  | "acceptAlways"
  | "decline"
  /** 拒绝，且以后都直接拒绝（ACP 的 reject_always）。 */
  | "declineAlways"
  /** 拒绝并立即中断回合。 */
  | "cancel";

/** 审批对象，与 Agent 无关（ADR-0014 第 3 条；界面按它选卡片样式）。 */
export type ApprovalSubject = "command" | "file" | "permission" | "question" | "tool";

/** 这张审批卡可选的决策；由适配器按 Agent 实际提供的选项给出，界面只显示这些。 */
export interface ApprovalOption {
  /** Agent 原生的选项 id（Codex 用决策名本身，ACP 用 optionId）；决定时原样带回。 */
  id: string;
  decision: ApprovalDecision;
  /** Agent 给的原始文字，界面按 decision 统一翻译，这里只作补充。 */
  label?: string;
}

/** 给界面看的审批内容，适配器从原生请求里取好；界面不再解析各家的原生字段。 */
export interface ApprovalDisplay {
  command?: string;
  cwd?: string;
  paths?: string[];
  reason?: string;
  toolName?: string;
  question?: string;
}

/** 各适配器在 approval.requested 载荷里都要带的中立字段（原生请求另放 request / extensions）。 */
export interface NeutralApprovalFields {
  subject: ApprovalSubject;
  options: ApprovalOption[];
  display: ApprovalDisplay;
}

export interface ApproveInput {
  sessionId: string;
  threadRef: ThreadRef;
  approvalRef: string;
  decision: ApprovalDecision;
  /** 用户选的选项 id（`ApprovalOption.id`）；Codex 不需要，ACP 回包要用。 */
  optionId?: string;
}

export interface ApproveResult {
  acknowledged: boolean;
}

export interface InterruptInput {
  sessionId: string;
  threadRef: ThreadRef;
  turnId: string;
}

export interface RuntimeSubscribeOptions {
  signal: AbortSignal;
}

export interface RuntimeSkill {
  name: string;
  description: string;
  path: string;
  scope: string;
  enabled: boolean;
}

/**
 * 向 Agent 要会话名（需求「会话自动命名」4.2）：Agent 自己起好的（Claude Code 的会话记录、ACP 的 session_info_update），
 * 或运行时另调一次模型起的（Codex 临时线程）。
 */
export interface SessionTitleInput {
  sessionId: string;
  threadRef: ThreadRef;
  /** 会话干活的目录（Claude Code 按它找会话记录）。 */
  cwd: string;
  /** 第一条用户消息的文字（只当数据交给模型，已截到起名够用的长度）。 */
  firstMessage: string;
  /** 会话的模型；null = 跟随默认。 */
  model: string | null;
  /** false：只取 Agent 已经起好的名字，不另调模型、不等（启动时给老会话补名，4.4）。不传为 true。 */
  mayGenerate?: boolean;
  signal?: AbortSignal;
}

export interface AgentRuntime {
  readonly runtimeId: string;
  readonly runtimeKind: string;
  /** 驱动的是哪家 Agent（配置表的 id）；不写时 Codex 运行时视为 codex（ADR-0014）。 */
  readonly agentId?: string;
  /** 能接 SuDuo 本机 MCP 工具服务（ADR-0015）；不支持的运行时继续用 dynamicTools。 */
  readonly supportsToolServer?: boolean;

  startThread(input: StartThreadInput): Promise<StartThreadResult>;
  /**
   * 发消息时、就绪检查之前调用：运行时可借此换掉过期的连接（Codex 接入变了换 app-server，有回合在跑时先等它们结束）。
   * 换下来的线程由 isThreadLoaded 报给监督器，按既有规则续接（续接失败就重建）。
   */
  prepareTurn?(threadRef: ThreadRef): Promise<void>;
  /** 线程还加载在运行时里吗；false 时监督器丢掉「就绪」记号重新续接。不实现视为加载着。 */
  isThreadLoaded?(threadRef: ThreadRef): boolean;
  startTurn(input: StartTurnInput): Promise<StartTurnResult>;
  /** 会话运行中或空闲时同步更新确认方式，使当前回合后续权限请求立即按新档位裁决。 */
  setApprovalMode?(input: { threadRef: ThreadRef; approvalMode: RuntimeApprovalMode }): Promise<void> | void;
  approve(input: ApproveInput): Promise<ApproveResult>;
  interrupt(input: InterruptInput): Promise<void>;
  /** 停止该会话在前台回合外仍在运行的后台子 Agent / 子线程 / 后台命令。 */
  stopBackgroundTasks?(input: { sessionId: string; threadRef: ThreadRef }): Promise<void>;
  /** 当前只有后台任务在跑（无活跃前台回合）的会话数，供桌面应用退出/更新前提示。 */
  backgroundOnlySessions?(): number;
  /** 还活着的 Agent 进程数（Agent 升级后它们仍是旧版本；自动升级要等它为 0，ADR-0035）。 */
  liveProcessCount?(): number;
  subscribe(options: RuntimeSubscribeOptions): AsyncIterable<RuntimeEventDraft>;
  /**
   * 回复一次客户端自定义工具调用。调用引用已失效（连接换代、Codex 已撤回）时返回
   * `{ delivered: false }`，不抛错：调用方只需记日志。
   */
  respondToolCall?(input: RespondToolCallInput): Promise<{ delivered: boolean }>;
  /** 这次工具调用还在等回包吗（没被 Codex 撤回、连接没换代）。 */
  isToolCallPending?(callRef: string): boolean;

  /**
   * 把额外的 skills 根目录登记进 runtime 自身的注册表。
   * 不登记的话，runtime 不认识这些 skill，消息里的 skill 引用会被静默忽略。
   */
  setExtraSkillRoots?(roots: readonly string[]): Promise<void>;
  /** runtime 注册表里对该工作目录可见的 skills（UI 的真相源）。 */
  listSkills?(cwd: string): Promise<RuntimeSkill[]>;
  /** 启用/停用 skill（停用可为其余 skill 让出描述预算）。 */
  setSkillEnabled?(name: string, enabled: boolean): Promise<void>;
  /**
   * 发消息前（能力层 C1-3 复核）：线程现有的 Skill 挂载与现在该挂的比对。mountFor 按会话给出现在该挂的；
   * 给不出（不是这个会话、读不了能力库）时返回 undefined，运行时不动它。不能在回合中途生效：Codex 标为待重载、空闲时续接，
   * Claude 下个回合重启查询。返回被标为待重载、要续接（或重建）的线程。
   */
  refreshSkills?(mountFor: (sessionId: string) => RuntimeSkillMount | undefined): string[];
  /**
   * 会话名（需求「会话自动命名」）：拿得到返回名字（未清洗），拿不到（没起、超时、出错）返回 null，不抛错。
   * 不实现视为这家 Agent 不起名（会话停在第一条消息的占位名）。
   */
  sessionTitle?(input: SessionTitleInput): Promise<string | null>;
}
