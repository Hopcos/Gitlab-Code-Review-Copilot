export interface Site { gitlabUrl: string; serviceUrls: string[]; test: { issueKey?: string; docUrl?: string; docTitle?: string } }
export function hasLocalSite(): boolean;
export function readSite(name: string): Site;
export function siteFor(mode: string): Site;
export function hostPattern(url: string): string;
