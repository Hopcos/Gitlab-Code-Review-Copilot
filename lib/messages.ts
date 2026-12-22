import type { JumpTarget, Loc } from './page';
/** 侧边栏 → 页面 */
export type PageRequest =
  | { type: 'ping' }
  | { type: 'jump'; target: JumpTarget; idleSince?: number }
  | { type: 'back' }
  | { type: 'isLegacy' };
/** 页面 → 侧边栏（长连接） */
export type PageEvent = { type: 'loc'; loc: Loc | null } | { type: 'ask' };
export const PORT = 'crc-follow';
