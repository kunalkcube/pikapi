import { randomUUID } from 'node:crypto';
import { IncrementalContextIndexer, type EmbeddingsClient } from '@pikapi/ai-client';
import type { ContextChunkRow, ContextDocumentRow, PersonaProfileRow } from '@pikapi/db';
import { describe, expect, it, vi } from 'vitest';
import {
  GOOGLE_DOC_MIME,
  GOOGLE_SHEET_MIME,
  GoogleDriveClient,
  GoogleGmailClient,
  WorkspaceContextSyncService,
  buildDriveAllowlistQuery,
  isGmailMessageExcluded,
  parseRawGmailMessage,
  stripHtmlToText,
} from '../src/index.js';

function toBase64Url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function createInMemoryContextRepo() {
  const documents = new Map<string, ContextDocumentRow>();
  const chunksByDoc = new Map<string, ContextChunkRow[]>();

  return {
    documents,
    chunksByDoc,
    upsertDocument: async (input: {
      userId: string;
      sourceType: ContextDocumentRow['sourceType'];
      sourceId: string;
      title: string;
      sensitivity: ContextDocumentRow['sensitivity'];
      metadataJson?: Record<string, unknown>;
    }): Promise<ContextDocumentRow> => {
      const existing = [...documents.values()].find(
        (d) =>
          d.userId === input.userId &&
          d.sourceType === input.sourceType &&
          d.sourceId === input.sourceId,
      );
      const now = new Date();
      const doc: ContextDocumentRow = {
        id: existing?.id ?? randomUUID(),
        userId: input.userId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        title: input.title,
        sensitivity: input.sensitivity,
        metadataJson: input.metadataJson ?? {},
        syncedAt: now,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      documents.set(doc.id, doc);
      return doc;
    },
    listChunksByDocument: async (docId: string) => chunksByDoc.get(docId) ?? [],
    replaceDocumentChunks: async (
      doc: ContextDocumentRow,
      inputs: Array<{
        chunkIndex: number;
        content: string;
        contentHash: string;
        embedding?: number[] | null;
        metadataJson?: Record<string, unknown>;
      }>,
    ): Promise<ContextChunkRow[]> => {
      const now = new Date();
      const rows: ContextChunkRow[] = inputs.map((c) => ({
        id: randomUUID(),
        documentId: doc.id,
        userId: doc.userId,
        sourceType: doc.sourceType,
        sourceId: doc.sourceId,
        sensitivity: doc.sensitivity,
        chunkIndex: c.chunkIndex,
        content: c.content,
        contentHash: c.contentHash,
        tsv: '',
        embedding: c.embedding ?? null,
        metadataJson: c.metadataJson ?? {},
        createdAt: now,
        updatedAt: now,
      }));
      chunksByDoc.set(doc.id, rows);
      return rows;
    },
  };
}

describe('WorkspaceContextSyncService (Allowlist-First Gmail & Drive Sync)', () => {
  it('ingests ZERO items when gmailAllowlist and driveAllowlist are empty', async () => {
    const userId = randomUUID();
    const listMessagesSpy = vi.fn();
    const listFilesSpy = vi.fn();

    const gmailClient = new GoogleGmailClient({
      getAccessToken: async () => 'token',
      fetchFn: listMessagesSpy,
    });
    const driveClient = new GoogleDriveClient({
      getAccessToken: async () => 'token',
      fetchFn: listFilesSpy,
    });

    const contextRepo = createInMemoryContextRepo();
    const embedSpy = vi.fn<EmbeddingsClient['embed']>(async (texts) =>
      texts.map(() => Array.from({ length: 1024 }, () => 0.1)),
    );
    const indexer = new IncrementalContextIndexer({
      contextRepo,
      embeddingsClient: { embed: embedSpy },
    });

    const syncService = new WorkspaceContextSyncService({
      personaRepo: {
        findByUserId: async () => ({
          id: randomUUID(),
          userId,
          roleSummary: '',
          currentFocus: '',
          styleGuide: '',
          styleExamplesJson: [],
          neverDiscloseRules: [],
          voiceId: null,
          gmailAllowlist: [],
          driveAllowlist: [],
          ownerPresencePolicy: 'shadow_notetaker',
          dailyAutoJoinDefault: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      gmailClient,
      driveClient,
      indexer,
    });

    const res = await syncService.syncUserContext(userId);
    expect(res.gmail.allowlistCount).toBe(0);
    expect(res.gmail.fetchedCount).toBe(0);
    expect(res.gmail.indexedCount).toBe(0);
    expect(res.drive.allowlistCount).toBe(0);
    expect(res.drive.fetchedCount).toBe(0);
    expect(res.drive.indexedCount).toBe(0);
    expect(listMessagesSpy).not.toHaveBeenCalled();
    expect(listFilesSpy).not.toHaveBeenCalled();
    expect(embedSpy).not.toHaveBeenCalled();
    expect(contextRepo.documents.size).toBe(0);
  });

  it('enforces allowlists, excludes personal/HR/sensitive threads & docs, and skips re-embedding unchanged chunks', async () => {
    const userId = randomUUID();
    let docContent = 'Pikapi sprint 3 rollout plan: OAuth and Calendar sync complete.';

    const gmailFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith('/users/me/messages')) {
        const q = url.searchParams.get('q') ?? '';
        expect(q).toContain('-category:personal');
        expect(q).toContain('-label:HR');
        return new Response(
          JSON.stringify({
            messages: [
              { id: 'msg-allowed-1', threadId: 'th-1' },
              { id: 'msg-personal-2', threadId: 'th-2' },
              { id: 'msg-hr-salary-3', threadId: 'th-3' },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.pathname.endsWith('/messages/msg-allowed-1')) {
        return new Response(
          JSON.stringify({
            id: 'msg-allowed-1',
            threadId: 'th-1',
            labelIds: ['INBOX', 'Label_Engineering'],
            payload: {
              headers: [
                { name: 'Subject', value: 'Weekly Engineering Sync Update' },
                { name: 'From', value: 'eng-updates@company.com' },
                { name: 'Date', value: 'Thu, 26 Nov 2026 09:00:00 +0000' },
              ],
              mimeType: 'multipart/alternative',
              parts: [
                {
                  mimeType: 'text/html',
                  body: {
                    data: toBase64Url('<p>Wrapped <b>OAuth</b> migration and Redis scheduler.</p>'),
                  },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }

      if (url.pathname.endsWith('/messages/msg-personal-2')) {
        return new Response(
          JSON.stringify({
            id: 'msg-personal-2',
            threadId: 'th-2',
            labelIds: ['INBOX', 'CATEGORY_PERSONAL'],
            payload: {
              headers: [{ name: 'Subject', value: 'Weekend flight tickets' }],
              mimeType: 'text/plain',
              body: { data: toBase64Url('Flight itinerary for Saturday.') },
            },
          }),
          { status: 200 },
        );
      }

      if (url.pathname.endsWith('/messages/msg-hr-salary-3')) {
        return new Response(
          JSON.stringify({
            id: 'msg-hr-salary-3',
            threadId: 'th-3',
            labelIds: ['INBOX'],
            payload: {
              headers: [{ name: 'Subject', value: 'Q4 Payroll & Salary Adjustment' }],
              mimeType: 'text/plain',
              body: { data: toBase64Url('Confidential salary band details for team.') },
            },
          }),
          { status: 200 },
        );
      }

      return new Response('Not found', { status: 404 });
    });

    const driveFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === '/drive/v3/files') {
        return new Response(
          JSON.stringify({
            files: [
              { id: 'doc-eng-1', name: 'Pikapi Architecture Spec', mimeType: GOOGLE_DOC_MIME },
              { id: 'sheet-sprint-2', name: 'Sprint Velocity Tracker', mimeType: GOOGLE_SHEET_MIME },
              { id: 'doc-hr-3', name: 'HR Compensation & Salary Bands', mimeType: GOOGLE_DOC_MIME },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.pathname === '/drive/v3/files/doc-eng-1/export') {
        expect(url.searchParams.get('mimeType')).toBe('text/plain');
        return new Response(docContent, { status: 200 });
      }

      if (url.pathname === '/drive/v3/files/sheet-sprint-2/export') {
        expect(url.searchParams.get('mimeType')).toBe('text/csv');
        return new Response('Task,Owner,Status\nT3 Google Sync,Kunal,In Progress\n', {
          status: 200,
        });
      }

      if (url.pathname === '/drive/v3/files/doc-hr-3/export') {
        throw new Error('Excluded HR doc should never be exported!');
      }

      return new Response('Not found', { status: 404 });
    });

    const gmailClient = new GoogleGmailClient({
      getAccessToken: async () => 'token',
      fetchFn: gmailFetch,
    });
    const driveClient = new GoogleDriveClient({
      getAccessToken: async () => 'token',
      fetchFn: driveFetch,
    });

    const contextRepo = createInMemoryContextRepo();
    const embedSpy = vi.fn<EmbeddingsClient['embed']>(async (texts) =>
      texts.map(() => Array.from({ length: 1024 }, () => 0.25)),
    );
    const indexer = new IncrementalContextIndexer({
      contextRepo,
      embeddingsClient: { embed: embedSpy },
    });

    const persona: PersonaProfileRow = {
      id: randomUUID(),
      userId,
      roleSummary: '',
      currentFocus: '',
      styleGuide: '',
      styleExamplesJson: [],
      neverDiscloseRules: [],
      voiceId: null,
      gmailAllowlist: ['eng-updates@company.com'],
      driveAllowlist: ['Engineering Docs'],
      ownerPresencePolicy: 'shadow_notetaker',
      dailyAutoJoinDefault: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const syncService = new WorkspaceContextSyncService({
      personaRepo: { findByUserId: async () => persona },
      gmailClient,
      driveClient,
      indexer,
    });

    // First sync: 1 Gmail + 2 Drive docs indexed; 2 Gmail + 1 Drive excluded
    const first = await syncService.syncUserContext(userId);
    expect(first.gmail.indexedCount).toBe(1);
    expect(first.gmail.excludedCount).toBe(2);
    expect(first.drive.indexedCount).toBe(2);
    expect(first.drive.excludedCount).toBe(1);
    expect(contextRepo.documents.size).toBe(3);

    const storedDocs = [...contextRepo.documents.values()];
    expect(storedDocs.map((d) => d.sourceId).sort()).toEqual([
      'doc-eng-1',
      'msg-allowed-1',
      'sheet-sprint-2',
    ]);
    const gmailDocChunks = contextRepo.chunksByDoc.get(
      storedDocs.find((d) => d.sourceId === 'msg-allowed-1')!.id,
    )!;
    expect(gmailDocChunks[0]?.content).toContain('Wrapped OAuth migration and Redis scheduler.');

    const embedCallsAfterFirstSync = embedSpy.mock.calls.length;
    expect(embedCallsAfterFirstSync).toBeGreaterThan(0);

    // Second sync with unchanged content: 0 re-embeddings!
    embedSpy.mockClear();
    const second = await syncService.syncUserContext(userId);
    expect(second.gmail.unchangedCount).toBe(1);
    expect(second.gmail.indexedCount).toBe(0);
    expect(second.drive.unchangedCount).toBe(2);
    expect(second.drive.indexedCount).toBe(0);
    expect(embedSpy).not.toHaveBeenCalled();

    // Update 1 Drive doc -> only that doc re-embeds
    docContent = 'Pikapi sprint 3 rollout plan: OAuth, Calendar sync, and Recap Emailer verified.';
    const third = await syncService.syncUserContext(userId);
    expect(third.gmail.unchangedCount).toBe(1);
    expect(third.drive.unchangedCount).toBe(1);
    expect(third.drive.indexedCount).toBe(1);
    expect(embedSpy).toHaveBeenCalledTimes(1);
  });

  it('strips HTML scripts/attachments, escapes Drive query quotes, enforces pagination & payload caps, and isolates per-rule/per-item failures', async () => {
    // HTML & attachment sanitization
    expect(
      stripHtmlToText('<head><title>Hidden</title></head><style>body{}</style><script>alert(1)</script><p>Hello &amp; &#x27;world&#x27;!</p>'),
    ).toBe("Hello & 'world'!");

    const parsedGmail = parseRawGmailMessage({
      id: 'm1',
      threadId: 't1',
      payload: {
        mimeType: 'multipart/mixed',
        headers: [{ name: 'Subject', value: 'Status' }],
        parts: [
          {
            mimeType: 'text/plain',
            body: { data: toBase64Url('Main email body text.') },
          },
          {
            mimeType: 'text/plain',
            filename: 'secret-attachment.txt',
            body: { data: toBase64Url('Attachment data must be skipped') },
          },
        ],
      },
    });
    expect(parsedGmail.textBody).toBe('Main email body text.');
    expect(parsedGmail.textBody).not.toContain('Attachment data');

    // Unicode zero-width obfuscation still caught by Gmail exclusion filter
    expect(
      isGmailMessageExcluded({
        labelIds: ['INBOX'],
        subject: 'Q4 S\u200Balary Update',
        from: 'ops@company.com',
        textBody: 'Normal text',
      }).excluded,
    ).toBe(true);

    // Drive query literal escaping prevents query injection
    const driveQuery = buildDriveAllowlistQuery("Kunal's Q4\\Notes");
    expect(driveQuery).toEqual({
      kind: 'query',
      value: "name contains 'Kunal\\'s Q4\\\\Notes' and trashed = false",
    });

    // Pagination cap, payload truncation, and per-rule/per-item error isolation
    const userId = randomUUID();
    const indexedContents: string[] = [];
    let gmailListPages = 0;

    const syncService = new WorkspaceContextSyncService({
      personaRepo: {
        findByUserId: async () => ({
          id: randomUUID(),
          userId,
          roleSummary: '',
          currentFocus: '',
          styleGuide: '',
          styleExamplesJson: [],
          neverDiscloseRules: [],
          voiceId: null,
          gmailAllowlist: ['rule-broken', 'rule-ok'],
          driveAllowlist: ['file:bad-file', 'file:huge-file'],
          ownerPresencePolicy: 'shadow_notetaker',
          dailyAutoJoinDefault: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      gmailClient: {
        listMessages: async ({ q } = {}) => {
          if (q?.includes('rule-broken')) {
            throw new Error('Gmail rule 500');
          }
          gmailListPages++;
          return {
            messages: [{ id: `msg-p${gmailListPages}`, threadId: `th-${gmailListPages}` }],
            nextPageToken: `page-${gmailListPages + 1}`, // would loop forever without maxPagesPerRule!
          };
        },
        getMessage: async (id) => {
          if (id === 'msg-p1') {
            throw new Error('Corrupt message 1');
          }
          return {
            id,
            threadId: 'th-2',
            labelIds: ['INBOX'],
            snippet: 'ok',
            internalDate: undefined,
            subject: 'Clean Update',
            from: 'team@company.com',
            to: 'kunal@company.com',
            date: '2026-11-26',
            textBody: 'X'.repeat(500),
            htmlBody: '',
          };
        },
      },
      driveClient: {
        listFiles: async () => ({ files: [] }),
        getFileMetadata: async (fileId) => {
          if (fileId === 'bad-file') {
            throw new Error('File 404');
          }
          return { id: fileId, name: 'Huge Spec', mimeType: GOOGLE_DOC_MIME };
        },
        exportFileText: async () => 'D'.repeat(500),
      },
      indexer: {
        indexDocument: async (input) => {
          indexedContents.push(input.content);
          return {
            document: {} as ContextDocumentRow,
            chunks: [],
            embeddedCount: 1,
            reusedCount: 0,
            unchanged: false,
          };
        },
      },
    });

    const result = await syncService.syncUserContext(userId, {
      maxMessagesPerRule: 10,
      maxPagesPerRule: 2,
      maxDocumentChars: 120,
    });

    expect(gmailListPages).toBe(2); // capped by maxPagesPerRule
    expect(result.gmail.failedCount).toBe(2); // 1 failed rule + 1 failed message
    expect(result.gmail.indexedCount).toBe(1); // msg-p2 still indexed!
    expect(result.drive.failedCount).toBe(1); // bad-file isolated
    expect(result.drive.indexedCount).toBe(1); // huge-file still indexed!
    expect(indexedContents.every((c) => c.length <= 120)).toBe(true);
  });
});
