import { createHash } from 'node:crypto';
import type { IncrementalContextIndexer } from '@pikapi/ai-client';
import type { Logger, SensitivityLevel } from '@pikapi/core';
import type { PersonaProfileRepository } from '@pikapi/db';
import type { GoogleDriveClient, GoogleDriveFile, GoogleGmailClient, GmailMessage } from './clients.js';
import { GoogleNeedsAuthError } from './errors.js';

export const DEFAULT_EXCLUDED_GMAIL_LABELS = [
  'CATEGORY_PERSONAL',
  'HR',
  'PAYROLL',
  'SALARY',
  'CONFIDENTIAL',
  'PRIVATE',
] as const;

export const DEFAULT_EXCLUDED_SENSITIVE_TERMS = [
  'category:personal',
  'HR',
  'payroll',
  'salary',
  'confidential',
  'private',
] as const;

export const DEFAULT_MAX_DOCUMENT_CHARS = 200_000;
export const DEFAULT_MAX_PAGES_PER_RULE = 10;

const GMAIL_QUERY_EXCLUSIONS =
  '-category:personal -label:HR -label:payroll -label:salary -label:confidential -label:private';

const ZERO_WIDTH_REGEX = /[\u200B-\u200D\uFEFF\u00AD]/g;

function normalizeForMatch(value: string): string {
  return value.normalize('NFKC').replace(ZERO_WIDTH_REGEX, '');
}

export function computeContentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildTermRegex(term: string): RegExp {
  const normalized = normalizeForMatch(term).trim();
  const escaped = escapeRegExp(normalized).replace(/\s+/g, '\\s+');
  const startsWord = /^[\p{L}\p{N}_]/u.test(normalized);
  const endsWord = /[\p{L}\p{N}_]$/u.test(normalized);
  return new RegExp(
    `${startsWord ? '(?<![\\p{L}\\p{N}_])' : ''}${escaped}${endsWord ? '(?![\\p{L}\\p{N}_])' : ''}`,
    'iu',
  );
}

function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function isGmailMessageExcluded(
  message: Pick<GmailMessage, 'labelIds' | 'subject' | 'textBody' | 'from'>,
  options: {
    excludedTerms?: readonly string[];
    excludedLabels?: readonly string[];
    allowExcludedOverride?: boolean;
  } = {},
): { excluded: boolean; reason?: string } {
  if (options.allowExcludedOverride) {
    return { excluded: false };
  }

  const labelIds = Array.isArray(message.labelIds) ? message.labelIds : [];
  const excludedLabels = new Set(
    (options.excludedLabels ?? DEFAULT_EXCLUDED_GMAIL_LABELS).map((l) => l.toUpperCase()),
  );
  for (const label of labelIds) {
    const upper = label.toUpperCase();
    if (excludedLabels.has(upper)) {
      return { excluded: true, reason: `excluded_label:${label}` };
    }
  }

  const terms = options.excludedTerms ?? DEFAULT_EXCLUDED_SENSITIVE_TERMS;
  const haystacks = [
    message.subject ?? '',
    message.from ?? '',
    message.textBody ?? '',
    labelIds.join(' '),
  ].map(normalizeForMatch);

  for (const term of terms) {
    if (!term.trim()) continue;
    const regex = buildTermRegex(term);
    if (haystacks.some((text) => regex.test(text))) {
      return { excluded: true, reason: `excluded_term:${term}` };
    }
  }

  return { excluded: false };
}

export function isDriveFileExcluded(
  file: Pick<GoogleDriveFile, 'name' | 'trashed'>,
  contentText: string,
  options: {
    excludedTerms?: readonly string[];
    allowExcludedOverride?: boolean;
  } = {},
): { excluded: boolean; reason?: string } {
  if (file.trashed) {
    return { excluded: true, reason: 'trashed' };
  }
  if (options.allowExcludedOverride) {
    return { excluded: false };
  }

  const terms = options.excludedTerms ?? DEFAULT_EXCLUDED_SENSITIVE_TERMS;
  const haystacks = [file.name ?? '', contentText ?? ''].map(normalizeForMatch);
  for (const term of terms) {
    if (!term.trim()) continue;
    const regex = buildTermRegex(term);
    if (haystacks.some((text) => regex.test(text))) {
      return { excluded: true, reason: `excluded_term:${term}` };
    }
  }

  return { excluded: false };
}

export function buildGmailAllowlistQuery(entry: string, excludeSensitive = true): string {
  const trimmed = entry.trim();
  let clause: string;
  if (/^(?:from|to|subject|label|in|has|category):/i.test(trimmed) || trimmed.includes(':')) {
    clause = `(${trimmed})`;
  } else if (trimmed.includes('@')) {
    clause = `(from:${trimmed} OR to:${trimmed})`;
  } else {
    const escapedQuotes = trimmed.replace(/"/g, '\\"');
    const quoted = /\s/.test(trimmed) || trimmed.includes('"') ? `"${escapedQuotes}"` : trimmed;
    clause = `(label:${quoted} OR ${quoted})`;
  }

  if (!excludeSensitive) {
    return clause;
  }
  return `${clause} ${GMAIL_QUERY_EXCLUSIONS}`;
}

export function buildDriveAllowlistQuery(entry: string): { kind: 'file_id' | 'query'; value: string } {
  const trimmed = entry.trim();
  if (trimmed.startsWith('file:')) {
    return { kind: 'file_id', value: trimmed.slice('file:'.length).trim() };
  }
  if (trimmed.startsWith('folder:')) {
    const folderId = escapeDriveQueryLiteral(trimmed.slice('folder:'.length).trim());
    return { kind: 'query', value: `'${folderId}' in parents and trashed = false` };
  }
  if (trimmed.includes(' in parents') || trimmed.includes(' contains ') || trimmed.includes('=')) {
    return { kind: 'query', value: trimmed };
  }
  // Looks like a raw Google Drive file or folder ID (e.g. 1AbC..._xyz, >=15 chars, no whitespace)
  if (/^[a-zA-Z0-9_-]{15,}$/.test(trimmed)) {
    const escaped = escapeDriveQueryLiteral(trimmed);
    return { kind: 'query', value: `'${escaped}' in parents and trashed = false` };
  }
  const escapedName = escapeDriveQueryLiteral(trimmed);
  return { kind: 'query', value: `name contains '${escapedName}' and trashed = false` };
}

export interface SourceSyncStats {
  allowlistCount: number;
  fetchedCount: number;
  indexedCount: number;
  unchangedCount: number;
  excludedCount: number;
  failedCount: number;
  embeddedChunks: number;
  reusedChunks: number;
}

export interface WorkspaceContextSyncResult {
  userId: string;
  gmail: SourceSyncStats;
  drive: SourceSyncStats;
}

export interface SyncUserContextOptions {
  maxMessagesPerRule?: number;
  maxFilesPerRule?: number;
  maxPagesPerRule?: number;
  maxDocumentChars?: number;
  sensitivity?: SensitivityLevel;
  allowExcludedOverride?: boolean;
  excludedTerms?: readonly string[];
  excludedLabels?: readonly string[];
}

export interface WorkspaceContextSyncServiceDeps {
  personaRepo: Pick<PersonaProfileRepository, 'findByUserId'>;
  gmailClient: Pick<GoogleGmailClient, 'listMessages' | 'getMessage'>;
  driveClient: Pick<GoogleDriveClient, 'listFiles' | 'getFileMetadata' | 'exportFileText'>;
  indexer: Pick<IncrementalContextIndexer, 'indexDocument'>;
  logger?: Logger;
}

function emptyStats(allowlistCount: number): SourceSyncStats {
  return {
    allowlistCount,
    fetchedCount: 0,
    indexedCount: 0,
    unchangedCount: 0,
    excludedCount: 0,
    failedCount: 0,
    embeddedChunks: 0,
    reusedChunks: 0,
  };
}

function truncateDocument(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  // Avoid splitting a UTF-16 surrogate pair
  let end = maxChars;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

export class WorkspaceContextSyncService {
  private readonly personaRepo: WorkspaceContextSyncServiceDeps['personaRepo'];
  private readonly gmailClient: WorkspaceContextSyncServiceDeps['gmailClient'];
  private readonly driveClient: WorkspaceContextSyncServiceDeps['driveClient'];
  private readonly indexer: WorkspaceContextSyncServiceDeps['indexer'];
  private readonly logger: Logger | undefined;

  constructor(deps: WorkspaceContextSyncServiceDeps) {
    this.personaRepo = deps.personaRepo;
    this.gmailClient = deps.gmailClient;
    this.driveClient = deps.driveClient;
    this.indexer = deps.indexer;
    this.logger = deps.logger;
  }

  async syncUserContext(
    userId: string,
    options: SyncUserContextOptions = {},
  ): Promise<WorkspaceContextSyncResult> {
    const persona = await this.personaRepo.findByUserId(userId);
    const gmailAllowlist = (persona?.gmailAllowlist ?? []).map((s) => s.trim()).filter(Boolean);
    const driveAllowlist = (persona?.driveAllowlist ?? []).map((s) => s.trim()).filter(Boolean);

    const gmailStats = await this.syncGmail(userId, gmailAllowlist, options);
    const driveStats = await this.syncDrive(userId, driveAllowlist, options);

    return {
      userId,
      gmail: gmailStats,
      drive: driveStats,
    };
  }

  private async syncGmail(
    userId: string,
    allowlist: string[],
    options: SyncUserContextOptions,
  ): Promise<SourceSyncStats> {
    const stats = emptyStats(allowlist.length);
    if (allowlist.length === 0) {
      return stats;
    }

    const seenMessageIds = new Set<string>();
    const excludeSensitive = !options.allowExcludedOverride;
    const maxMessagesPerRule = Math.max(1, options.maxMessagesPerRule ?? 25);
    const maxPagesPerRule = Math.max(1, options.maxPagesPerRule ?? DEFAULT_MAX_PAGES_PER_RULE);
    const maxDocumentChars = Math.max(100, options.maxDocumentChars ?? DEFAULT_MAX_DOCUMENT_CHARS);

    for (const entry of allowlist) {
      const q = buildGmailAllowlistQuery(entry, excludeSensitive);
      const collectedRefs: Array<{ id: string; threadId: string }> = [];

      try {
        let pageToken: string | undefined;
        let pages = 0;
        const seenPageTokens = new Set<string>();

        while (collectedRefs.length < maxMessagesPerRule && pages < maxPagesPerRule) {
          const remaining = maxMessagesPerRule - collectedRefs.length;
          const listRes = await this.gmailClient.listMessages({
            q,
            maxResults: remaining,
            ...(pageToken ? { pageToken } : {}),
          });
          pages++;

          for (const ref of listRes.messages) {
            collectedRefs.push(ref);
            if (collectedRefs.length >= maxMessagesPerRule) break;
          }

          if (
            !listRes.nextPageToken ||
            collectedRefs.length >= maxMessagesPerRule ||
            seenPageTokens.has(listRes.nextPageToken)
          ) {
            break;
          }
          seenPageTokens.add(listRes.nextPageToken);
          pageToken = listRes.nextPageToken;
        }
      } catch (err) {
        if (err instanceof GoogleNeedsAuthError) {
          throw err;
        }
        stats.failedCount++;
        this.logger?.warn(
          {
            userId,
            allowlistEntry: entry,
            err: err instanceof Error ? err.message : 'Unknown error',
          },
          'Failed to list Gmail messages for allowlist rule; continuing with next rule',
        );
        continue;
      }

      for (const ref of collectedRefs) {
        if (seenMessageIds.has(ref.id)) continue;
        seenMessageIds.add(ref.id);
        stats.fetchedCount++;

        try {
          const message = await this.gmailClient.getMessage(ref.id);
          const exclusion = isGmailMessageExcluded(message, {
            excludedTerms: options.excludedTerms,
            excludedLabels: options.excludedLabels,
            allowExcludedOverride: options.allowExcludedOverride,
          });
          if (exclusion.excluded) {
            stats.excludedCount++;
            this.logger?.debug(
              { userId, messageId: message.id, reason: exclusion.reason },
              'Excluded Gmail message from context sync',
            );
            continue;
          }

          const bodyText = message.textBody.trim();
          if (!bodyText) {
            continue;
          }

          const formattedContent = truncateDocument(
            [
              message.subject ? `Subject: ${message.subject}` : null,
              message.from ? `From: ${message.from}` : null,
              message.date ? `Date: ${message.date}` : null,
              '',
              bodyText,
            ]
              .filter((line) => line !== null)
              .join('\n')
              .trim(),
            maxDocumentChars,
          );

          const contentHash = computeContentHash(formattedContent);
          const result = await this.indexer.indexDocument({
            userId,
            sourceType: 'gmail',
            sourceId: message.id,
            title: message.subject.trim() || `Gmail thread ${message.threadId}`,
            sensitivity: options.sensitivity ?? 'internal_only',
            content: formattedContent,
            metadata: {
              threadId: message.threadId,
              from: message.from,
              to: message.to,
              date: message.date,
              labelIds: message.labelIds,
              docContentHash: contentHash,
            },
          });

          if (result.unchanged) {
            stats.unchangedCount++;
          } else {
            stats.indexedCount++;
          }
          stats.embeddedChunks += result.embeddedCount;
          stats.reusedChunks += result.reusedCount;
        } catch (err) {
          if (err instanceof GoogleNeedsAuthError) {
            throw err;
          }
          stats.failedCount++;
          this.logger?.warn(
            {
              userId,
              messageId: ref.id,
              err: err instanceof Error ? err.message : 'Unknown error',
            },
            'Failed to sync Gmail message',
          );
        }
      }
    }

    return stats;
  }

  private async syncDrive(
    userId: string,
    allowlist: string[],
    options: SyncUserContextOptions,
  ): Promise<SourceSyncStats> {
    const stats = emptyStats(allowlist.length);
    if (allowlist.length === 0) {
      return stats;
    }

    const seenFileIds = new Set<string>();
    const filesToSync: GoogleDriveFile[] = [];
    const maxFilesPerRule = Math.max(1, options.maxFilesPerRule ?? 25);
    const maxPagesPerRule = Math.max(1, options.maxPagesPerRule ?? DEFAULT_MAX_PAGES_PER_RULE);
    const maxDocumentChars = Math.max(100, options.maxDocumentChars ?? DEFAULT_MAX_DOCUMENT_CHARS);

    for (const entry of allowlist) {
      const target = buildDriveAllowlistQuery(entry);
      if (target.kind === 'file_id') {
        if (!target.value || seenFileIds.has(target.value)) {
          continue;
        }
        try {
          const file = await this.driveClient.getFileMetadata(target.value);
          seenFileIds.add(file.id);
          filesToSync.push(file);
        } catch (err) {
          if (err instanceof GoogleNeedsAuthError) {
            throw err;
          }
          stats.failedCount++;
          this.logger?.warn(
            {
              userId,
              allowlistEntry: entry,
              fileId: target.value,
              err: err instanceof Error ? err.message : 'Unknown error',
            },
            'Failed to fetch Drive file metadata for allowlist rule; continuing with next rule',
          );
        }
        continue;
      }

      try {
        let pageToken: string | undefined;
        let pages = 0;
        let collectedForRule = 0;
        const seenPageTokens = new Set<string>();

        while (collectedForRule < maxFilesPerRule && pages < maxPagesPerRule) {
          const remaining = maxFilesPerRule - collectedForRule;
          const listRes = await this.driveClient.listFiles({
            q: target.value,
            pageSize: remaining,
            ...(pageToken ? { pageToken } : {}),
          });
          pages++;

          for (const file of listRes.files) {
            collectedForRule++;
            if (!seenFileIds.has(file.id)) {
              seenFileIds.add(file.id);
              filesToSync.push(file);
            }
            if (collectedForRule >= maxFilesPerRule) break;
          }

          if (
            !listRes.nextPageToken ||
            collectedForRule >= maxFilesPerRule ||
            seenPageTokens.has(listRes.nextPageToken)
          ) {
            break;
          }
          seenPageTokens.add(listRes.nextPageToken);
          pageToken = listRes.nextPageToken;
        }
      } catch (err) {
        if (err instanceof GoogleNeedsAuthError) {
          throw err;
        }
        stats.failedCount++;
        this.logger?.warn(
          {
            userId,
            allowlistEntry: entry,
            err: err instanceof Error ? err.message : 'Unknown error',
          },
          'Failed to list Drive files for allowlist rule; continuing with next rule',
        );
      }
    }

    for (const file of filesToSync) {
      stats.fetchedCount++;

      // Skip folders directly
      if (file.mimeType === 'application/vnd.google-apps.folder') {
        continue;
      }

      try {
        const preExclusion = isDriveFileExcluded(file, '', {
          excludedTerms: options.excludedTerms,
          allowExcludedOverride: options.allowExcludedOverride,
        });
        if (preExclusion.excluded) {
          stats.excludedCount++;
          this.logger?.debug(
            { userId, fileId: file.id, name: file.name, reason: preExclusion.reason },
            'Excluded Drive file from context sync before export',
          );
          continue;
        }

        const exported = await this.driveClient.exportFileText(file.id, file.mimeType);
        const rawText = truncateDocument(exported.trim(), maxDocumentChars);
        if (!rawText) {
          continue;
        }

        const contentExclusion = isDriveFileExcluded(file, rawText, {
          excludedTerms: options.excludedTerms,
          allowExcludedOverride: options.allowExcludedOverride,
        });
        if (contentExclusion.excluded) {
          stats.excludedCount++;
          this.logger?.debug(
            { userId, fileId: file.id, name: file.name, reason: contentExclusion.reason },
            'Excluded Drive file from context sync after export',
          );
          continue;
        }

        const contentHash = computeContentHash(rawText);
        const result = await this.indexer.indexDocument({
          userId,
          sourceType: 'drive',
          sourceId: file.id,
          title: file.name,
          sensitivity: options.sensitivity ?? 'internal_only',
          content: rawText,
          metadata: {
            mimeType: file.mimeType,
            modifiedTime: file.modifiedTime ?? null,
            webViewLink: file.webViewLink ?? null,
            docContentHash: contentHash,
          },
        });

        if (result.unchanged) {
          stats.unchangedCount++;
        } else {
          stats.indexedCount++;
        }
        stats.embeddedChunks += result.embeddedCount;
        stats.reusedChunks += result.reusedCount;
      } catch (err) {
        if (err instanceof GoogleNeedsAuthError) {
          throw err;
        }
        stats.failedCount++;
        this.logger?.warn(
          {
            userId,
            fileId: file.id,
            name: file.name,
            err: err instanceof Error ? err.message : 'Unknown error',
          },
          'Failed to sync Drive file',
        );
      }
    }

    return stats;
  }
}
