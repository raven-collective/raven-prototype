// What may be sent here, and what is wrong with what is in the tray, said before Send.
// The server decides again when a file is declared; this is so nobody finds out late.

import { attachmentLimits, canSendImages, fileKindLimits, type AttachmentLimits, type HandOverLimits } from "../chat/attachments";
import { canTransferFiles } from "./available";
import { fileSize } from "./format";
import type { FileUsage } from "./filesApi";

export interface SendLimits {
  images: boolean;
  /** Null when this server takes no files: then nothing offers to send one. */
  file: { maxBytes: number; chunkSize: number } | null;
  /** The administrator lets this account send files. */
  mayFile: boolean;
  /** The account's whole quota, when it has one and its use is not known yet. */
  quotaBytes: number | null;
  maxPerMessage: number;
  /** Set where a file can go straight to the other person, without being stored. */
  handOver: HandOverLimits | null;
}

/** Whether the server announces files and this app can send them. Without both, nothing about sending them is shown. */
export function serverTakesFiles(properties: Record<string, unknown> | undefined): boolean {
  return canTransferFiles && fileKindLimits(attachmentLimits(properties)) !== null;
}

export function sendLimits(limits: AttachmentLimits | null, capabilities: { sendFiles?: boolean; maxFilesGb?: number | null }, direct = false): SendLimits | null {
  if (!limits) return null;
  const images = canSendImages(limits);
  const file = canTransferFiles ? fileKindLimits(limits) : null;
  if (!images && !file) return null;
  return {
    images,
    file,
    mayFile: capabilities.sendFiles !== false,
    quotaBytes: typeof capabilities.maxFilesGb === "number" ? capabilities.maxFilesGb * 1024 ** 3 : null,
    maxPerMessage: limits.maxPerMessage,
    handOver: (direct && file && limits.handOver) || null,
  };
}

/** The types this app sends as a photo. Any other image goes as a file. */
const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export const isPhotoType = (contentType: string) => PHOTO_TYPES.has(contentType.toLowerCase());

export interface FileProblem {
  text: string;
  /** Settings › Files says more, or is where room is made. */
  settings: boolean;
}

/**
 * Why each file can't be sent, by its id; files with no problem are left out. The quota
 * is spent in the tray's order, so the first ones that fit are the ones that stay fine.
 */
export function fileProblems(files: Array<{ id: string; size: number; handOver?: boolean }>, limits: SendLimits, usage: FileUsage | null): Map<string, FileProblem> {
  const problems = new Map<string, FileProblem>();
  const allowed = limits.mayFile && usage?.allowed !== false;
  const quota = usage ? usage.limitBytes ?? null : limits.quotaBytes;
  let left = quota === null ? Infinity : Math.max(quota - (usage?.usedBytes ?? 0), 0);
  const instead = limits.handOver ? " Hand it over instead: then it isn’t stored." : "";
  for (const { id, size, handOver } of files) {
    if (!limits.file) problems.set(id, { text: "This server doesn’t take files.", settings: false });
    else if (!allowed) problems.set(id, { text: "Sending files is turned off for your account.", settings: true });
    else if (size <= 0) problems.set(id, { text: "This file is empty.", settings: false });
    // Nothing is kept, so there is nothing to run out of.
    else if (handOver && limits.handOver) continue;
    else if (size > limits.file.maxBytes) problems.set(id, { text: `This file is ${fileSize(size)}. Files on this server can be up to ${fileSize(limits.file.maxBytes)}.${instead}`, settings: false });
    else if (size > left) problems.set(id, { text: `This file needs ${fileSize(size)}. You have ${fileSize(left, "down")} of ${fileSize(quota!)} left.${instead}`, settings: true });
    else left -= size;
  }
  return problems;
}

/** "1.8 GB of 5 GB used", or only the amount for an account with no limit or that can't send. */
export function usageLine({ usedBytes, limitBytes, allowed }: FileUsage): string {
  return allowed && limitBytes !== undefined ? `${fileSize(usedBytes)} of ${fileSize(limitBytes)} used` : `${fileSize(usedBytes)} used`;
}
