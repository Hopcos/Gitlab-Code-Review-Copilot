import type { JumpTarget, Loc } from './page';
/** 侧边栏 → 页面 */
export type PageRequest =
  | { type: 'ping' }
  | { type: 'jump'; target: JumpTarget; idleSince?: number }
  | { type: 'back' }
  | { type: 'isLegacy' }
  | { type: 'setViewed'; hashes: string[]; on: boolean }
  | { type: 'post'; path: string; body: object };
export interface PostResult { status: number; error?: string }
/** 页面 → 侧边栏（长连接） */
export type PageEvent = { type: 'loc'; loc: Loc | null } | { type: 'ask' }
  /** 页面上 Viewed 勾选的变化；initial 为页面已有的勾选 */
  | { type: 'viewed'; hashes: string[]; on: boolean; initial?: boolean };
export const PORT = 'crc-follow';
