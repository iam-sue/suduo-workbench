/** 项目邀请（被邀请人一侧、邀请链接加入与认证限频提示）。 */
export const projectInvitations = {
  /** 侧栏与手机端的邀请提醒入口。 */
  inbox: {
    label: "项目邀请",
    buttonAria: (count: number) => `项目邀请，${String(count)} 条待接受`,
    title: "收到的项目邀请",
    empty: "暂时没有待接受的邀请",
    prompt: (inviter: string, project: string) => `${inviter}邀请你加入 ${project}`,
    accept: "加入",
    decline: "拒绝",
    accepted: (project: string) => `已加入「${project}」`,
    declined: "已拒绝邀请",
  },
  /** 新用户空状态里的待接受邀请区块。 */
  noProjects: {
    heading: (count: number) => `待接受的邀请 · ${String(count)}`,
  },
  /** 项目切换器菜单入口与粘贴邀请链接对话框。 */
  joinLink: {
    menuItem: "用邀请链接加入",
    title: "用邀请链接加入",
    description: "粘贴项目管理员发给你的邀请链接，确认后以成员身份加入。",
    inputLabel: "邀请链接",
    inputPlaceholder: "例如 https://suduo.example.com/join/…",
    invalidLink: "这不是有效的邀请链接",
    differentServer: (address: string) => `这个链接属于另一个服务器 ${address}`,
    unsupportedServer: "这个服务器还不支持邀请链接",
    continue: "继续",
    cancel: "取消",
  },
  /** 「确认加入」对话框（站内邀请与邀请链接共用）。 */
  confirm: {
    title: "加入项目",
    loading: "正在读取邀请信息…",
    prompt: (inviter: string, project: string) => `${inviter}邀请你加入「${project}」`,
    alreadyMemberTitle: "你已在这个项目里",
    alreadyMemberDescription: (project: string) => `你已经是「${project}」的成员了，可以直接打开项目。`,
    join: "加入",
    openProject: "打开项目",
    cancel: "取消",
    close: "关闭",
    joined: (project: string) => `已加入「${project}」`,
  },
  /** 邀请失效与认证限频提示。 */
  errors: {
    invalid: "这个邀请已失效，请向项目管理员要新的",
    rateLimited: (minutes: number) => `尝试太频繁，请 ${String(minutes)} 分钟后再试`,
  },
};
