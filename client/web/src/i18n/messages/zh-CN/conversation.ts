import type { ReactNode } from "react";

/**
 * 会话（需求 §4.5）：会话列表与会话页、会话头、模型与推理强度、审批坞、消息流（回合、过程卡、用户消息）、
 * 状态行、完成提醒。会话事件投影出来的步骤标题在 timeline 分区，会话状态名在 feedback 分区，
 * 输入框与排队面板（含排队暂停原因）在 workbench 分区。
 */
export const conversation = {
  /** 会话标题为空时的显示名。 */
  untitled: "未命名会话",
  /** 会话列表栏。 */
  list: {
    label: "会话列表",
    title: "会话",
    create: "新建",
    collapse: "收起会话列表",
    collapseTitle: "收起会话列表（⌘B）",
    expand: "展开会话列表",
    expandTitle: "展开会话列表（⌘B）",
    searchLabel: "搜索会话",
    searchPlaceholder: "搜索会话、需求编号或成员任务",
    clearSearch: "清除搜索",
    filtersLabel: "筛选会话",
    /** 来源切换（会话列表按来源分组与置顶 R1）：分段选择的读屏名；Lark 看板 / SuDuo 看板用 larkBoard.source。 */
    sourceLabel: "按来源筛选会话",
    sources: {
      all: "全部",
      general: "普通会话",
    },
    /** 置顶区的标题。 */
    pinned: "置顶",
    /** 拖动排序（会话列表拖动排序）：「移动」菜单、恢复默认顺序、读屏播报。 */
    order: {
      /** 列表头部的「排序」按钮（这个项目里拖过任何一处才出现）。 */
      menu: "排序",
      resetAll: "全部恢复默认顺序",
      /** 「普通会话」切换项（平铺、没有组头）里的组内恢复。 */
      resetGeneral: "普通会话恢复默认顺序",
      resetGroup: "组内恢复默认顺序",
      move: "移动",
      moveToTop: "移到最上",
      moveUp: "上移",
      moveDown: "下移",
      /** 读屏：能拖的行与组头的说明。 */
      dragInstructions: "按住鼠标拖动可以调整先后，只能在同一处里调；用键盘请打开「…」菜单里的「移动」。",
      drag: {
        /** 拿不到名字时的泛称。 */
        fallbackItem: "这一项",
        pickedUp: (item: string) => `已拿起 ${item}`,
        over: (item: string, position: number, total: number) => `${item} 移到第 ${String(position)} 位，共 ${String(total)} 位`,
        overNone: (item: string) => `${item} 不在能放下的位置，松手会放回原位`,
        dropped: (item: string, position: number, total: number) => `已把 ${item} 放在第 ${String(position)} 位，共 ${String(total)} 位`,
        droppedUnchanged: (item: string) => `已放下 ${item}，位置没变`,
        cancelled: (item: string) => `已取消拖动，${item} 放回原位`,
      },
    },
    group: {
      general: "普通会话",
      /** 老会话没有记需求编号与标题、也查不到时。 */
      untitled: "未命名需求",
      count: (count: number) => `${String(count)} 个会话`,
      showMore: (count: number) => `还有 ${String(count)} 个`,
      showLess: "收起",
      newSession: (name: string) => `在「${name}」下开始会话`,
      moreActions: (name: string) => `「${name}」的更多操作`,
      openRequirement: "打开需求",
      pin: "置顶",
      unpin: "取消置顶",
      /** 折叠时组头的汇总状态（读屏与悬停）。 */
      attention: {
        approval: "组里有会话等你确认",
        error: "组里有会话上一轮失败",
        running: "组里有会话在运行",
      },
    },
    filters: {
      all: "全部",
      running: "运行中",
      runningCount: (count: number) => `运行中 ${String(count)}`,
      needsMe: "需要我",
      needsMeCount: (count: number) => `需要我 ${String(count)}`,
      /** 已结束（会话列表已结束分栏）：「全部」不含它们。 */
      ended: "已结束",
      allHint: "不含已结束的",
      roomTasks: "房间任务",
    },
    loading: "正在加载会话",
    empty: {
      roomTasks: {
        title: "这个项目还没有房间任务",
        description: "你共享到这个项目讨论里的 Agent 被同事 @ 后，它在你电脑上执行的任务会列在这里，可以随时查看或停止。",
      },
      sessions: {
        title: "这个项目还没有会话",
        description: "在需求页从某个需求开始会话，或者新建一个项目会话。别的项目的会话在左上角切换项目后查看。",
      },
      /** 来源切换下这一类还没有会话。 */
      general: {
        title: "还没有普通会话",
        description: "点右上角「新建」开一个项目会话。",
      },
      lark: {
        title: "还没有从 Lark 行开的会话",
        description: "在需求页的 Lark 看板里打开一行，点「开始会话」。",
      },
      suduo: {
        title: "还没有需求会话",
        description: "在需求页打开一条需求，点「开始会话」。",
      },
      /** 「已结束」里还没有（会话列表已结束分栏）。 */
      ended: {
        title: "还没有已结束的会话",
        description: "在会话或需求组的「…」菜单里点「标为已结束」，它就会从「全部」挪到这里。",
      },
      /** 「全部」里的都结束了。 */
      allEnded: {
        title: "没有进行中的会话",
        description: "这里的会话都已结束，在「已结束」里。",
      },
      noMatch: (keyword: string) => `没有找到「${keyword}」`,
      noMatchHint: "换个关键词，或按需求编号搜索，例如 REQ-12。",
      noRunning: "没有正在运行的会话",
      noNeedsMe: "没有需要你处理的会话",
      filterHint: "切到「全部」看看所有会话。",
    },
    loadMore: "加载更早的会话",
    /** 按最后活动分组：今天、昨天用 common.time，其余归「更早」。 */
    earlier: "更早",
    row: {
      /** 最后一句是你说的时，前面加的称呼。 */
      previewFromYou: "你：",
      renameLabel: "会话名称",
      moreActions: (title: string) => `会话「${title}」的更多操作`,
      rename: "重命名",
      openInRoom: "在讨论里查看",
      archive: "归档",
      delete: "删除…",
      /** 普通会话置顶单个会话；需求会话置顶整条需求（R8）。 */
      pin: "置顶",
      unpin: "取消置顶",
      pinRequirement: "置顶这条需求",
      unpinRequirement: "取消置顶这条需求",
      awaitingApproval: (count: number) => (count > 0 ? `等你确认（${String(count)} 项）` : "等你确认"),
      /** 「…」里打开卡片（会话列表标记与备注卡片 4.5，放在「置顶」下面）。 */
      openCard: "备注与标记…",
    },
    /** 会话与需求组的标记（会话列表标记与备注卡片 R1）：卡住 / 搁置 / 已结束（原「已完成」，会话列表已结束分栏 R1）。 */
    marks: {
      blocked: "卡住",
      parked: "搁置",
      done: "已结束",
      /** 读屏与悬停：小标签的全称。 */
      badge: (label: string) => `标记：${label}`,
      hasNote: "有备注",
    },
    /** 已结束（会话列表已结束分栏）：「…」里一键标、分栏旁的状态点、搜索提示、批量。 */
    ended: {
      end: "标为已结束",
      unend: "取消已结束",
      endStale: "把一段时间没动的标为已结束…",
      /** 「已结束」旁的状态点（读屏与悬停）。 */
      attention: {
        approval: "已结束的会话里有等你确认的",
        error: "已结束的会话里有上一轮失败的",
        running: "已结束的会话里有在运行的",
      },
      moreMatches: (count: number) => `已结束里还有 ${String(count)} 个匹配 ·`,
      view: "查看",
      stale: {
        title: "把一段时间没动的普通会话标为已结束",
        description: "「普通会话」组里很久没动的挪进「已结束」，标完可以撤销。",
        daysLabel: "多久没动",
        days: (days: number) => `${String(days)} 天没动`,
        count: (count: number) => `会标 ${String(count)} 个会话。卡住、搁置、置顶的，和运行中、等你确认、上一轮失败的不动。`,
        none: "没有符合的会话（卡住、搁置、置顶的，和运行中、等你确认、上一轮失败的不动）。",
        confirm: "标为已结束",
      },
    },
    /** 备注与标记卡片（4.5、4.6）。 */
    card: {
      label: (name: string) => `「${name}」的备注与标记`,
      markedTime: (time: string) => `${time} 标的`,
      noMark: "没有标记",
      noteHeading: "备注",
      noNote: "还没有备注",
      addNote: "添加备注",
      edit: "编辑",
      save: "保存",
      cancel: "取消",
      notePlaceholder: "为什么停、在等什么、下次从哪儿接着做……",
      noteWrittenAt: (time: string) => `${time} 写的`,
      noteLength: (count: number, max: number) => `${String(count)} / ${String(max)}`,
      saveHint: "⌘ / Ctrl + Enter 保存，Esc 取消",
      draftRestored: "这是上次没保存的内容",
      discardDraft: "放弃",
      overwritten: (time: string) => `这条备注 ${time} 在别处改过，已换成你这次写的`,
      restoreOverwritten: "恢复成那一版",
      dismissOverwritten: "知道了",
      markHeading: "标记",
      clearMark: "清除",
      status: {
        running: "运行中",
        error: "上一轮失败",
        completed: "这一轮已完成",
        idle: "空闲",
      },
      lastLine: (text: string) => `最后：${text}`,
      belongsTo: (name: string) => `属于 ${name}`,
      counts: {
        total: (count: number) => `${String(count)} 个会话`,
        running: (count: number) => `${String(count)} 运行中`,
        approval: (count: number) => `${String(count)} 等你确认`,
        error: (count: number) => `${String(count)} 上一轮失败`,
        blocked: (count: number) => `${String(count)} 卡住`,
        parked: (count: number) => `${String(count)} 搁置`,
        done: (count: number) => `${String(count)} 已结束`,
      },
      board: {
        value: (label: string) => `看板上：${label}`,
        loading: "看板上：读取中…",
        unavailable: "看板状态暂时读不到",
      },
      openRequirement: "打开需求",
    },
  },
  /** 会话页：列表上的操作反馈、没选会话时的占位、删除确认。 */
  page: {
    regionLabel: "会话区",
    renameFailed: "没能重命名",
    archived: (title: string) => `已归档「${title}」`,
    undo: "撤销",
    undoArchiveFailed: "没能撤销归档",
    archiveFailed: "没能归档",
    deleted: (title: string) => `已删除「${title}」`,
    deleteFailed: "没能删除",
    pinFailed: "没能置顶",
    unpinFailed: "没能取消置顶",
    /** 拖动、移动、恢复默认顺序没写进本机服务：顺序退回之前。 */
    orderSaveFailed: "顺序没保存上",
    /** 标记与备注（会话列表标记与备注卡片）：没写进本机服务时退回之前。 */
    markFailed: "标记没保存上",
    noteFailed: "备注没保存上",
    markedDone: (name: string) => `已把「${name}」标为已结束`,
    /** 你又在里面干活了，「已结束」自动取消（会话列表标记与备注卡片 4.7）。 */
    doneCleared: (name: string) => `已取消「${name}」的已结束标记`,
    /** 批量结束（会话列表已结束分栏 4.3）。 */
    endedMany: (count: number) => `已把 ${String(count)} 个会话标为已结束`,
    endManyFailed: (count: number) => `有 ${String(count)} 个会话没标上`,
    undoEndManyFailed: (count: number) => `有 ${String(count)} 个会话没取消掉已结束`,
    listFailed: (message: string) => `没能读取会话列表：${message}`,
    createDisabled: {
      noProject: "还没有项目：先在左上角新建一个项目",
      archivedProject: "当前项目已归档，不能新建会话",
    },
    placeholder: {
      title: "选一个会话继续",
      description: "从左侧列表打开会话；也可以在需求页从某个需求开始会话，或者新建一个项目会话。点列表右上角按钮或按 ⌘B 收起或展开列表。",
      descriptionTouch: "从左侧列表打开会话；也可以在需求页从某个需求开始会话，或者新建一个项目会话。点列表右上角按钮收起或展开列表。",
    },
    deleteConfirm: {
      title: (title: string) => `删除会话「${title}」？`,
      description: "删除后对话记录不能恢复；项目文件和检查点不受影响。",
      confirm: "删除",
      /** 这个会话往下还有会话（委派、接着做）时多问一句。 */
      withChildren: (count: number) => `同时删除它往下的 ${String(count)} 个会话（委派、接着做）`,
    },
  },
  /** 会话头。 */
  header: {
    titleLabel: "会话标题",
    rename: "重命名会话",
    backgroundRunning: (count: number) => (count > 1 ? `后台运行中（${String(count)}）` : "后台运行中"),
    requirementHint: "关联需求：在检查面板查看",
    requirementFallback: "关联需求",
    noticesTitle: "运行提示",
    openInspector: "打开检查面板",
    closeInspector: "收起检查面板",
    inspector: "检查面板",
  },
  /**
   * 会话头的「会话信息」（能力层一期 C1-5a，需求 4.4）：本会话挂了哪些能力（我的 MCP、Skills）与运行提示。
   * 运行提示的标题沿用 header.noticesTitle。
   */
  sessionInfo: {
    button: "会话信息",
    /** 有运行提示时按钮的可访问名。 */
    buttonWithNotices: (count: number) => `会话信息（运行提示 ${String(count)} 条）`,
    title: "会话信息",
    /** 开场带的项目知识（需求「项目记忆、知识库与工作方式」4.5）：建线程那一刻列给 Agent 的文档与记忆。 */
    opening: {
      title: "开场带的项目知识",
      hint: "建这个会话的线程时，开场说明里列给 Agent 的文档与记忆。之后文档改了、记忆删了，这里不变。",
      unknown: "没有记录：不知道这个会话开场时带了哪些项目知识（记录这项信息之前建的会话、讨论里的任务、没关联项目的会话都没有记录）。",
      knowledge: (listed: number, total: number) => `知识库：目录里列了 ${String(listed)} 篇（当时一共 ${String(total)} 篇，其余靠搜索找）`,
      knowledgeBare: (total: number) => `知识库：没有列目录（当时一共 ${String(total)} 篇，靠搜索找）`,
      noKnowledge: "知识库：没带（开关关着、没找到知识库、里面没有文档，或当时读不出来）",
      entry: "入口文档",
      evergreen: "常青文档",
      requirement: "这条需求的文档",
      memory: (listed: number, total: number) => `记忆：索引里列了 ${String(listed)} 条（当时一共 ${String(total)} 条）`,
      memoryEmpty: "记忆：当时还没有记忆",
      noMemory: "记忆：没带（记忆关着，或当时读不出来）",
      more: (count: number) => `另有 ${String(count)} 项没列出`,
      /** 这个会话按项目的哪一档工作方式开的（K3）。 */
      playbookDocs: "工作方式：文档驱动（开场带了工作规则；内置的流程 Skill 挂上没有，看上面的能力清单）",
      playbookLight: "工作方式：轻量",
      playbookUnknown: "工作方式：当时没读到项目的设置（比如没连上团队服务器），按轻量走的",
      playbookCarried: "（线程重建时没读到项目的设置，沿用的是这个会话上一次的；项目的档位这期间可能已经改了）",
      playbookSubordinate: "工作方式：委派、评审、并行试做的会话不带项目的工作规则和内置的流程 Skill——分级与确认由发起的会话负责",
      recordedAt: (time: string) => `记于 ${time}`,
    },
    capabilities: {
      title: "能力",
      mcpTitle: "我的 MCP",
      toolCount: (total: number, read: number, write: number) => `${String(total)} 个工具：${String(read)} 个只读 / ${String(write)} 个写`,
      toolCountUnknown: "工具数还不知道（没测试过，也还没连上过）",
      writeConfirm: "写操作在调用之前会请你确认",
      /** 只读会话（评审等）：写操作直接拒绝，不弹确认。 */
      writeReadonly: "只读会话：写操作不执行",
      /** 这次本机服务运行里还没接上过：列的是下次开回合时会挂的。 */
      mcpPending: "SuDuo 这次启动后，这个会话还没接上：下面是下次开回合时会挂上的。",
      skillsTitle: "Skills",
      native: "原生",
      degraded: "降级",
      nativeHint: "这家 Agent 原生加载这个 Skill",
      degradedNote: "这家 Agent 通过 SuDuo 的 skill_list / skill_read 读取 Skill",
      room: "房间会话（讨论里 @ 的共享 Agent）不提供我的能力：不挂我的 MCP，也不挂 Skills",
      skillsReadonly: "Claude 只读档用不了 Skill：Skill 已挂上，但这一档里模型调用不了",
      empty: "这个会话没有挂我的能力。",
      add: "去「设置 › 我的能力」添加",
      /** 挂载在开回合、续接时定下。 */
      footnote: "按开回合或续接时的设置挂载；之后改了启用，下次续接才生效。",
    },
  },
  /** 输入框底栏的模型与推理强度（本会话）。档位名在 sessions.effort。 */
  model: {
    defaultModel: "默认模型",
    defaultEffort: "默认",
    chipTitle: "模型与推理强度（本会话，下个回合生效）",
    menuLabel: "本会话 · 下个回合生效",
    model: "模型",
    effort: "推理强度",
    followDefault: "跟随默认",
    loading: "正在获取可用模型…",
    loadFailed: "没能取到模型列表，可以到「设置 › AI Agent › Codex」的接入里检查",
    isDefault: "默认",
    openSettings: "Codex 的接入与默认设置…",
    /** 非 Codex 会话：这家 Agent 的设置在「AI Agent」。 */
    openAgentSettings: "AI Agent 设置…",
    /** 芯片的提示：Agent 报的当前实际模型（A4）。 */
    actual: (model: string) => `当前实际模型：${model}`,
    noEfforts: "这个模型没有可选的推理强度",
    /** 「跟随默认」旁的说明：没在 SuDuo 里给这家设默认时（A4）。 */
    followAgentDefault: (agent: string) => `跟随 ${agent} 自己的默认`,
  },
  /** 审批坞：普通审批与 SuDuo 写工具的确认卡。 */
  approval: {
    label: "等你确认",
    /** 标题写 Agent 的名字（多 Agent S12：「Claude Code 想运行命令」）；不知道是哪家时写「Agent」。 */
    question: {
      command: (agent: string | null) => `${agent ?? "Agent"} 想运行命令`,
      fileChange: (agent: string | null) => `${agent ?? "Agent"} 想修改文件`,
      permissions: (agent: string | null) => `${agent ?? "Agent"} 想变更权限`,
      other: (agent: string | null) => `${agent ?? "Agent"} 请你确认后继续`,
      /** 命令审批里向已在运行的命令（终端）输入内容。 */
      stdin: (agent: string | null) => `${agent ?? "Agent"} 想向正在运行的命令输入内容`,
      /** Claude Code 自动档：命令在沙箱里跑，要联网时按主机问。 */
      network: (agent: string | null) => `${agent ?? "Agent"} 的命令要联网，访问这个地址`,
    },
    editFiles: (count: number, agent: string | null) => `${agent ?? "Agent"} 想修改 ${String(count)} 个文件`,
    /** 多个待确认时：眼下处理的总是第 1 个。 */
    position: (total: number) => `第 1 个，共 ${String(total)} 个`,
    cwd: (cwd: string) => `在 ${cwd}`,
    viewPatch: (path: string) => `查看 ${path} 的改动`,
    /** 审批卡获焦时的按键提示，两个按键是渲染好的组件。 */
    keyHint: (keys: { approve: ReactNode; decline: ReactNode }): ReactNode[] => [keys.approve, " 批准 · ", keys.decline, " 拒绝"],
    approve: "批准",
    decline: "拒绝",
    moreOptions: "更多批准选项",
    acceptForSession: {
      title: "本会话都允许",
      description: "同类操作不再询问",
    },
    cancel: {
      title: "拒绝并中断",
      description: "停止 Agent 当前这一轮",
    },
    /** 发评论、发布确认版的确认卡：对外且不能撤回，只能点按钮确认。 */
    tool: {
      sending: "正在发出…",
      sendWarning: "发出后不能撤回",
      send: "发出",
      dontSend: "不发",
    },
    /** 工具调用前确认卡（能力层一期，ADR-0020）：SuDuo 工具服务里的写工具调用之前问你。 */
    /** Lark 写工具的确认卡（需求看板接入 Lark X4；需求 11.3「会话确认卡」）。 */
    lark: {
      titleWrite: (agent: string | null) => `${agent ?? "Agent"} 想写入 Lark`,
      titleCreate: (agent: string | null) => `${agent ?? "Agent"} 想在 Lark 里新建一行`,
      titleDelete: (agent: string | null) => `${agent ?? "Agent"} 想删除 Lark 里的一行`,
      /** 「注册流程简化（LK-12） · 以 小苏 的 Lark 身份写入」；没有锚点代号时括号里是行 id，读不到标题时只写行 id。 */
      recordLabel: (title: string, id: string | null) => (id === null ? title : `${title}（${id}）`),
      recordIdOnly: (id: string) => `行 ${id}`,
      untitledRecord: "（无标题）",
      newRecord: "新的一行",
      asWrite: (name: string) => `以 ${name} 的 Lark 身份写入`,
      asDelete: (name: string) => `以 ${name} 的 Lark 身份删除`,
      noIdentity: "还没登录 Lark",
      tableLabel: "要写入的字段",
      field: "字段",
      current: "当前",
      next: "写入后",
      empty: "（空）",
      previewTimeout: "5 秒内没读到当前值，下面只列出要写入的内容。",
      previewUnreadable: "读不到这一行现在的值，下面只列出要写入的内容。",
      rawParams: "原始参数",
      deleteWarning: "Lark 里删除后可能无法恢复。删除每次都要确认。",
      deleteAction: "删除这一行",
      /** 当前值或写入后的值太长，卡上只显示了前面一段。 */
      clipped: (max: number) => `内容较长，只显示前 ${max} 字；写入照完整内容。`,
      /** 出卡前没拿到这一行的预览（补充失败）：卡按原始参数列出要写的内容。 */
      previewMissing: "没拿到这一行的预览，下面按原始参数列出要写入的内容。",
    },
    /** Lark 发评论的确认卡（Lark 行评论需求 4.2）。 */
    larkComment: {
      titleCreate: (agent: string | null) => `${agent ?? "Agent"} 想在 Lark 里发评论`,
      titleReply: (agent: string | null) => `${agent ?? "Agent"} 想在 Lark 里回复评论`,
      newComment: "发一条新评论",
      replyTo: (author: string, time: string | null) => `回复 ${author}${time === null ? "" : ` · ${time}`}`,
      someone: "Lark 用户",
      replyUnreadable: "读不到被回复的这条评论的内容",
      replyOtherRow: (recordId: string) => `这条评论不在这一行上（在 ${recordId} 上），回复会出现在那一行的评论下面`,
      replyUnknownRow: "没法确认这条评论在哪一行，回复会出现在它所在的那一行",
      scopeMissing: "你登录 Lark 时没有授予「添加评论」，同意后多半会失败（管理员开通后重新登录即可）",
      textLabel: "评论正文",
      asIdentity: (name: string) => `以 ${name} 的 Lark 身份发出`,
      clipped: (max: number) => `正文较长，只显示前 ${max} 字；发出照完整内容。`,
      warning: "发出后其他人在 Lark 里能看到，SuDuo 不提供撤回。",
    },
    /** 建需求的确认卡（会话里查需求与建需求 4.3）。 */
    requirementCreate: {
      title: (agent: string | null) => `${agent ?? "Agent"} 想在 SuDuo 需求看板新建需求`,
      /** 副行「电商后台 · 以 小苏 的身份创建」的两段。 */
      project: (name: string) => `项目 ${name}`,
      asCreator: (name: string) => `以 ${name} 的身份创建`,
      tableLabel: "要新建的需求",
      field: { title: "标题", status: "状态", priority: "优先级", assignee: "负责人", summary: "描述" },
      unassigned: "未指派",
      empty: "（空）",
      summaryClipped: (max: number) => `描述较长，只显示前 ${max} 字；新建时照完整内容。`,
      /** 同名只告知，不拒绝（R7）。items 是「REQ-31「标题」」用顿号连起来。 */
      sameTitle: (items: string) => `项目里已有标题相同的需求：${items}`,
      sameTitleItem: (code: string, title: string) => `${code}「${title}」`,
      sameTitleJoin: "、",
      sameTitleUnchecked: "没能查全项目里有没有同名需求，请留意是否重复。",
      /** 卡上没带预览、参数里负责人是 me 时。 */
      assigneeMe: "你自己",
      previewMissing: "没拿到预览，下面按原始参数列出要新建的内容。",
      warning: "新建后全组可见；需求不能删除，建错了可以改标题或改成暂缓",
    },
    toolCall: {
      /** 「Claude Code 想调用 我的 MCP jira · create_issue」。 */
      title: (agent: string | null, what: string) => `${agent ?? "Agent"} 想调用 ${what}`,
      risk: "写操作",
      sourceSuDuo: "来源：SuDuo",
      sourceCapability: (name: string) => `来源：我的 MCP ${name}`,
      noParams: "（没有参数）",
      warning: "写操作可能改动外部系统，执行后不一定能撤回",
      /** Agent 没先来问（例如完全访问档），SuDuo 拦下了这次调用。 */
      fallback: "Agent 没有先来问，SuDuo 暂停了这次调用等你决定；等太久按未同意处理",
      accept: "同意",
      acceptForSession: "完全同意",
      /** 「完全同意」的说明（按钮悬停、运维写卡底部）：对本会话之后的所有写工具生效，生产写与删除 Lark 的行除外。 */
      acceptForSessionHint:
        "完全同意：本会话之后的写操作都不再询问——包括需求、Lark、我的 MCP 等写工具，以及运维账号在非生产环境的 MySQL 写语句与 SSH 命令；生产环境的写操作、删除 Lark 的行仍每次询问",
      decline: "拒绝",
    },
  },
  /** 消息流。 */
  stream: {
    /** 还什么都没显示、在取第一屏时。 */
    loading: "正在加载…",
    loadingHistory: "正在加载更早的记录…",
    historyFailed: "更早的记录没加载出来",
    historyRetry: "重试",
    newContent: "有新内容",
  },
  /** 一个回合：过程卡、改动卡、计划、错误卡与结束摘要旁的操作。 */
  turn: {
    truncatedHead: "更早的过程记录不在本机缓存里，这一轮只显示后半段。",
    /** Agent 没等你发消息、自己接着做的一轮（它起的后台任务有了结果，运行时报 trigger = agent）。 */
    agentTriggered: "这一轮是 Agent 自己接着做的（比如它起的后台任务有了结果），不是回你的消息。",
    thinking: "思考中…",
    waiting: "等你确认",
    exitCode: (code: number) => `退出码 ${String(code)}`,
    unfinished: "未完成",
    /** 步骤输出太长时只显示末尾。 */
    outputTruncated: (count: number) => `…（只显示最后 ${String(count)} 个字符）`,
    stepStatus: {
      waiting: "等你确认",
      completed: "完成",
      failed: "失败",
      declined: "已拒绝",
      aborted: "已停止",
    },
    changes: {
      writing: "正在修改文件…",
      /** 改动卡标题：按状态说这些文件怎样了。 */
      title: {
        declined: (count: number) => `改动已被拒绝 ${String(count)} 个文件`,
        failed: (count: number) => `改动没能写入 ${String(count)} 个文件`,
        aborted: (count: number) => `改动没有完成 ${String(count)} 个文件`,
        running: (count: number) => `正在修改 ${String(count)} 个文件`,
        done: (count: number) => `修改了 ${String(count)} 个文件`,
      },
      viewInInspector: (path: string) => `在检查面板查看 ${path} 的改动`,
      kind: {
        add: "新增",
        delete: "删除",
        update: "修改",
      },
    },
    plan: {
      label: "计划",
      completed: "已完成",
      inProgress: "进行中",
      pending: "待做",
    },
    error: {
      title: "这一轮没能完成",
      retry: "重试",
      retried: "已重新发送",
      /** 选的模型不可用（A4）：打开输入框底栏的模型菜单。 */
      switchModel: "换一个模型",
      /** 认证失败（没登录、Key 无效）时去这家 Agent 详情页的「接入」（A3，需求 4.10）。 */
      openAccess: "去接入",
    },
    viewChanges: "查看改动",
    restoreBefore: "回到开始前",
    shareToRoom: "分享到讨论",
    /** 讨论里 @ 共享会话触发的回合：回答和执行过程会回到该讨论（讨论与会话互通 C3）。 */
    replyToRoom: "回到讨论",
    replyToRoomHint: (roomName: string) => `这一回合的回答和执行过程会出现在讨论「${roomName}」里`,
  },
  /** 一句话摘要：步骤组折叠后一行、回合结束一行，各段用「 · 」连起来。 */
  summary: {
    read: (count: number) => `查看了 ${String(count)} 个文件`,
    search: (count: number) => `搜索了 ${String(count)} 次`,
    list: (count: number) => `列了 ${String(count)} 个目录`,
    command: (count: number) => `运行了 ${String(count)} 条命令`,
    tool: (count: number) => `调用了 ${String(count)} 次工具`,
    web: (count: number) => `搜索了 ${String(count)} 次网页`,
    approval: (count: number) => `确认了 ${String(count)} 次`,
    /** 一组里全是思考时。 */
    thinking: "思考",
    steps: (count: number) => `${String(count)} 个步骤`,
    /** 连续几条空思考合成的一行。 */
    thinkingRepeated: (count: number) => `思考 ×${String(count)}`,
    outcome: {
      running: "进行中",
      completed: "完成",
      interrupted: "已停止",
      failed: "失败",
      partial: "记录不完整",
    },
    duration: (duration: string) => `用时 ${duration}`,
    filesChanged: (count: number) => `修改 ${String(count)} 个文件`,
    commands: (count: number) => `运行 ${String(count)} 条命令`,
  },
  /**
   * 用户消息的归属（需求 R3 / R4），键是归属值：只说能证实的那一种。
   * 「已并入当前工作」的说明必须原样是「已记入当前正在跑的这一轮」，不得出现「会送到」一类的表述。
   */
  message: {
    attribution: {
      submitted: "已提交",
      merged: "已并入当前工作",
      "new-turn": "已作为新一轮",
    },
    mergedNote: "已记入当前正在跑的这一轮",
    /** 归属后面括注说明。 */
    mergedSuffix: (note: string) => `（${note}）`,
    interruptedNote: "这一轮被中断，这条可能没被处理到",
    imageAttachment: "图片附件",
    /** 讨论里真人发进共享会话的消息来源标签（讨论与会话互通 C3）。 */
    roomSource: {
      byOwner: (roomName: string) => `来自讨论 · ${roomName}`,
      byOther: (author: string, roomName: string) => `${author} · 来自讨论「${roomName}」`,
      /** 气泡只显示请求本身；交给 Agent 的整段内容（来源说明、话题上下文）折叠在这里。 */
      showFull: "查看交给 Agent 的完整内容",
      hideFull: "收起完整内容",
    },
  },
  /** SuDuo 代发消息的展示（R3 / R4 / R5）：一行事件、长消息折叠、派工单 / 评审说明卡片、来自发起方。 */
  notice: {
    delegationResult: (agent: string, task: string) => `${agent} 交回了『${task}』`,
    delegationResultFallback: "委派结果已交回",
    verdictReminder: (lead: string, task: string) => `已请 ${lead} 对『${task}』下验收结论`,
    verdictReminderNoTask: (lead: string) => `已请 ${lead} 下验收结论`,
    leadFallback: "主理 Agent",
    reviewResult: (agent: string, count: number) => `${agent} 的评审意见已交回 · ${String(count)} 条`,
    reviewResultStatus: (agent: string, status: string) => `${agent} 的评审意见已交回 · ${status}`,
    reviewResultFallback: "评审意见已交回",
    verifyPassed: "核实通过",
    verifyUnclear: "核实命令结果不明确",
    verifyNotSeen: "核实命令未跑",
    verifyJoin: "、",
    jumpToDelegation: "定位到委派卡片",
    jumpToReview: "定位到评审卡片",
    expandRaw: "展开原文",
    collapseRaw: "收起原文",
    expand: "展开",
    collapse: "收起",
    reviewApplyFallback: "交回评审意见",
    rulesApplyFallback: "应用项目 AI 规范",
    briefTitle: "派工单",
    reviewBriefTitle: "评审说明",
    criteriaCount: (count: number) => `验收标准 ${String(count)} 条`,
    fromAgent: (agent: string) => `来自 ${agent}`,
    fromInitiator: "来自发起方",
  },
  /** 输入框上方的状态行：当前步骤说成人话（按步骤类型说，不看标题文字）。 */
  status: {
    command: "正在执行命令",
    commandWith: (detail: string) => `正在执行 ${detail}`,
    file: "正在更新文件",
    fileWith: (detail: string) => `正在更新 ${detail}`,
    thinking: "正在思考",
    tool: (title: string) => `正在调用 ${title}`,
    toolWith: (title: string, detail: string) => `正在调用 ${title} · ${detail}`,
  },
  /** 会话画布（SessionRuntime）：提示、还原确认、检查面板、旧版与房间任务会话的说明、空会话。 */
  runtime: {
    conversationLabel: "对话",
    inspectorLabel: "检查面板",
    opening: "正在打开…",
    recovered: "会话已恢复，可继续工作；进行中回合可能中断，历史进度已自动补齐。",
    noCheckpoint: "这一轮开始前没有检查点，没法一键回到开始前。可以在检查面板的「环境」里看看有哪些检查点。",
    restored: "已回到这一轮开始前",
    outsideProject: (path: string) => `这个文件不在项目目录里，没法在检查面板里看改动：${path}`,
    retryMissing: "找不到这一轮最初发送的内容，请在输入框里重新发送。",
    restore: {
      title: "回到这一轮开始前？",
      ownAuto: (clock: string) => `项目文件会恢复到这一轮开始前自动存档时（${clock}）的状态。`,
      /** checkpoint 是检查点的显示名（按类型生成，与环境面板一致；不是检查点的普通提交为提交标题原文）。 */
      nearest: (checkpoint: string, clock: string) =>
        `这一轮开始前没有它自己的自动存档；最近的是「${checkpoint}」（${clock}），还原到它可能连带撤掉更早几轮的改动。`,
      /** lead 是上面两句之一。 */
      description: (lead: string) => `${lead}还原前会先自动存一份当前状态（包括新建的文件），需要时可以在检查面板的「环境」里还原回来。`,
      confirm: "回到开始前",
    },
    /** 在检查面板里看还没写入的改动时的标签。 */
    pendingPatch: "待确认",
    stopMismatch: {
      text: "刚才那一轮已经结束，现在在跑的是新的一轮。",
      stopCurrent: "停止当前这一轮",
      dismiss: "知道了",
    },
    dismissError: "关闭提示",
    fileTree: {
      label: "项目文件",
      empty: "当前目录为空。",
      emptyDirectory: "空目录",
    },
    legacy: {
      text: "这是旧版需求会话：需求信息不会再自动更新。新建会话即可用工具直接查看需求、评论和附件。",
      back: "回到需求",
    },
    roomTask: {
      text: "这是房间任务会话：由房间里的 @ 触发，回答会发回房间。这里只读；要私下追问请新开会话。",
      openInRoom: "在讨论里查看",
    },
    empty: {
      title: "准备好了",
      /** 两个按键（/ 与 @）是渲染好的组件。 */
      description: (keys: { skill: ReactNode; file: ReactNode }): ReactNode[] => [
        "直接描述要交给 Agent 的工作；输入 ",
        keys.skill,
        " 选择 skill，",
        keys.file,
        " 引用别的会话或项目文件。",
      ],
    },
    /** 手机档全屏检查面板与轻量文件 / 差异查看器（M1b）。 */
    mobileViewer: {
      backToSession: "会话",
      inlineView: "行内对比",
      wrapOn: "已换行",
      wrapOff: "不换行",
      toggleWrap: "切换自动换行",
      prevChange: "上一处",
      nextChange: "下一处",
      changePosition: (current: number, total: number) => `第 ${String(current)} / ${String(total)} 处改动`,
      noChanges: "无改动",
      largeDiffNotice: "文件改动较大，已按前后全文顺序显示。",
      fontSizeDecrease: "减小字号",
      fontSizeIncrease: "增大字号",
      lineCount: (count: number) => `共 ${String(count)} 行`,
      groupHeading: (label: string, count: number) => `${label}（${String(count)}）`,
    },
  },
  /** 手机端会话适配新增文案（M1a）。 */
  mobile: {
    list: {
      swipeHint: "左滑可快捷置顶或归档，点「…」或长按打开全部操作",
      filterAndSearch: "搜索与筛选",
      activeFilterClear: "清除筛选",
      projectSession: "项目会话",
    },
    header: {
      back: "返回",
      moreActions: "更多操作",
      inspector: "检查面板",
      sessionInfo: "会话信息",
      agent: "Agent",
      status: "状态",
      requirement: "关联需求",
      directory: "代码目录",
      branch: "分支",
      renameTitle: "重命名会话",
      renameSave: "保存",
      workMode: "分工设置",
      viewRequirement: "查看关联需求",
      openTrial: "并行试做比较",
    },
    stream: {
      backToLatest: "回到最新",
      copy: "复制",
      copied: "已复制",
      more: "更多",
    },
    approval: {
      collapsedBanner: (count: number) => `有 ${String(count)} 个待批准，点开处理`,
      expand: "展开全部",
      collapse: "收起",
      dangerConfirmTitle: "确认执行高风险操作？",
      dangerConfirmDescription: (title: string) => `这项操作涉及完全访问、运维或生产风险：${title}。确认后将立即执行。`,
      dangerConfirmAction: "确认批准",
    },
    composer: {
      plusLabel: "添加内容",
      plusTitle: "添加到消息",
      camera: "拍照",
      gallery: "相册",
      file: "文件",
      mention: "@ 提及",
      skills: "/ Skills",
      settingsTitle: "模型与权限档位",
      modelSection: "模型（下个回合生效）",
      effortSection: "推理强度",
      permissionSection: "权限档位",
      fullAccessHint: "（切换需二次确认）",
      contextUsage: "上下文用量",
      queueBar: (count: number) => `排队 ${String(count)} 条`,
      queuePaused: "排队已暂停",
      queueManage: "管理",
      queueTitle: "排队中的消息",
      placeholder: "发消息…",
      runningHint: "正在运行：发送会立即发出",
      recallLast: "取回上一条",
    },
  },
};
