import { plural } from "@suduo/client-contracts";
import type { Messages } from "../zh-CN/index.js";

export const projectInvitations = {
  inbox: {
    label: "Invitations",
    buttonAria: (count: number) =>
      plural("en", count, { one: "Project invitations, 1 pending", other: `Project invitations, ${String(count)} pending` }),
    title: "Project invitations",
    empty: "No pending invitations",
    prompt: (inviter: string, project: string) => `${inviter} invited you to join ${project}`,
    accept: "Join",
    decline: "Decline",
    accepted: (project: string) => `Joined “${project}”`,
    declined: "Invitation declined",
  },
  noProjects: {
    heading: (count: number) => `Pending invitations · ${String(count)}`,
  },
  joinLink: {
    menuItem: "Join with invite link",
    title: "Join with invite link",
    description: "Paste an invite link from a project admin to join the project as a member.",
    inputLabel: "Invite link",
    inputPlaceholder: "e.g. https://suduo.example.com/join/…",
    invalidLink: "This isn't a valid invite link",
    differentServer: (address: string) => `This link belongs to another server ${address}`,
    unsupportedServer: "This server doesn't support invite links yet",
    continue: "Continue",
    cancel: "Cancel",
  },
  confirm: {
    title: "Join project",
    loading: "Loading invitation…",
    prompt: (inviter: string, project: string) => `${inviter} invited you to join “${project}”`,
    alreadyMemberTitle: "You're already in this project",
    alreadyMemberDescription: (project: string) => `You're already a member of “${project}”. You can open it directly.`,
    join: "Join",
    openProject: "Open project",
    cancel: "Cancel",
    close: "Close",
    joined: (project: string) => `Joined “${project}”`,
  },
  errors: {
    invalid: "This invitation is no longer valid. Ask a project admin for a new one.",
    rateLimited: (minutes: number) =>
      plural("en", minutes, {
        one: "Too many attempts. Try again in 1 minute.",
        other: `Too many attempts. Try again in ${String(minutes)} minutes.`,
      }),
  },
} satisfies Messages["projectInvitations"];
