import { randomUUID } from 'node:crypto';
import {
  HybridRetriever,
  IncrementalContextIndexer,
  type EmbeddingsClient,
} from '@pikapi/ai-client';
import type { ContextChunkRow, ContextDocumentRow, PersonaProfileRow } from '@pikapi/db';
import { describe, expect, it } from 'vitest';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, SESSION_COOKIE_NAME, buildApp } from '../src/index.js';

const TEST_AUTH = {
  ownerEmail: 'kunal@company.com',
  ownerPassword: 'correct-horse-battery-staple',
  sessionSecret: 'test-session-secret-with-at-least-32-chars',
  cookieSecure: false,
};

function parseCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!setCookieHeader) return cookies;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of list) {
    const firstPart = raw.split(';')[0];
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx > 0) {
      cookies[firstPart.slice(0, eqIdx).trim()] = firstPart.slice(eqIdx + 1).trim();
    }
  }
  return cookies;
}

function createInMemoryVaultDeps() {
  const userId = '33333333-3333-4333-8333-333333333333';
  let persona: PersonaProfileRow | null = null;
  const documents = new Map<string, ContextDocumentRow>();
  const chunksByDoc = new Map<string, ContextChunkRow[]>();

  const embeddingsClient: EmbeddingsClient = {
    embed: async (inputs) => inputs.map(() => Array.from({ length: 1024 }, () => 0.1)),
  };

  const personaRepo = {
    findByUserId: async (uid: string) => (persona && persona.userId === uid ? persona : null),
    upsert: async (input: {
      userId: string;
      roleSummary?: string;
      currentFocus?: string;
      styleGuide?: string;
      styleExamplesJson?: Array<{ context: string; reply: string }>;
      neverDiscloseRules?: string[];
      voiceId?: string | null;
      gmailAllowlist?: string[];
      driveAllowlist?: string[];
      ownerPresencePolicy?: 'shadow_notetaker' | 'auto_leave';
      dailyAutoJoinDefault?: boolean;
    }): Promise<PersonaProfileRow> => {
      const now = new Date();
      persona = {
        id: persona?.id ?? randomUUID(),
        userId: input.userId,
        roleSummary: input.roleSummary ?? persona?.roleSummary ?? '',
        currentFocus: input.currentFocus ?? persona?.currentFocus ?? '',
        styleGuide: input.styleGuide ?? persona?.styleGuide ?? '',
        styleExamplesJson: input.styleExamplesJson ?? persona?.styleExamplesJson ?? [],
        neverDiscloseRules: input.neverDiscloseRules ?? persona?.neverDiscloseRules ?? [],
        voiceId: input.voiceId !== undefined ? input.voiceId : (persona?.voiceId ?? null),
        gmailAllowlist: input.gmailAllowlist ?? persona?.gmailAllowlist ?? [],
        driveAllowlist: input.driveAllowlist ?? persona?.driveAllowlist ?? [],
        ownerPresencePolicy:
          input.ownerPresencePolicy ?? persona?.ownerPresencePolicy ?? 'shadow_notetaker',
        dailyAutoJoinDefault:
          input.dailyAutoJoinDefault ?? persona?.dailyAutoJoinDefault ?? true,
        createdAt: persona?.createdAt ?? now,
        updatedAt: now,
      };
      return persona;
    },
    updateCurrentFocus: async (uid: string, currentFocus: string) => {
      if (!persona || persona.userId !== uid) return null;
      persona = { ...persona, currentFocus, updatedAt: new Date() };
      return persona;
    },
  };

  const contextRepo = {
    findDocumentById: async (id: string) => documents.get(id) ?? null,
    listDocuments: async (
      uid: string,
      opts: { sourceType?: string; sensitivity?: string; limit?: number } = {},
    ) => {
      return [...documents.values()]
        .filter((d) => d.userId === uid)
        .filter((d) => (!opts.sourceType ? true : d.sourceType === opts.sourceType))
        .filter((d) => (!opts.sensitivity ? true : d.sensitivity === opts.sensitivity))
        .slice(0, opts.limit ?? 100);
    },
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
    searchVectorChunks: async (opts: {
      userId: string;
      allowedSensitivities?: string[];
      limit?: number;
    }) => {
      const allowed = new Set(opts.allowedSensitivities ?? ['public_team', 'internal_only']);
      const all = [...chunksByDoc.values()]
        .flat()
        .filter((c) => c.userId === opts.userId && allowed.has(c.sensitivity));
      return all.slice(0, opts.limit ?? 10).map((chunk, i) => ({ chunk, score: 1 - i * 0.05 }));
    },
    searchBm25Chunks: async (opts: {
      userId: string;
      queryText: string;
      allowedSensitivities?: string[];
      limit?: number;
    }) => {
      const allowed = new Set(opts.allowedSensitivities ?? ['public_team', 'internal_only']);
      const tokens = opts.queryText.toLowerCase().split(/\s+/).filter(Boolean);
      const matched = [...chunksByDoc.values()]
        .flat()
        .filter((c) => c.userId === opts.userId && allowed.has(c.sensitivity))
        .filter((c) => tokens.some((t) => c.content.toLowerCase().includes(t)));
      return matched.slice(0, opts.limit ?? 10).map((chunk) => ({ chunk, score: 0.9 }));
    },
    deleteDocumentForUser: async (uid: string, docId: string) => {
      const existing = documents.get(docId);
      if (!existing || existing.userId !== uid) return false;
      documents.delete(docId);
      chunksByDoc.delete(docId);
      return true;
    },
  };

  const indexer = new IncrementalContextIndexer({
    contextRepo,
    embeddingsClient,
  });

  const retriever = new HybridRetriever({
    contextRepo,
    embeddingsClient,
  });

  return {
    resolveOwnerUser: async (email: string) => ({ id: userId, email }),
    personaRepo,
    contextRepo,
    indexer,
    retriever,
  };
}

describe('Vault REST API Routes (/api/persona & /api/context)', () => {
  it('manages persona, daily note, never-disclose rules, context documents, and hybrid search behind auth+CSRF', async () => {
    const app = await buildApp({
      auth: TEST_AUTH,
      logger: false,
      vault: createInMemoryVaultDeps(),
    });

    // Unauthenticated request rejected
    const unauth = await app.inject({ method: 'GET', url: '/api/persona' });
    expect(unauth.statusCode).toBe(401);

    // Login
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: TEST_AUTH.ownerEmail, password: TEST_AUTH.ownerPassword },
    });
    expect(loginRes.statusCode).toBe(200);
    const cookies = parseCookies(loginRes.headers['set-cookie']);
    const sessionCookie = cookies[SESSION_COOKIE_NAME]!;
    const csrfCookie = cookies[CSRF_COOKIE_NAME]!;
    const authCookies = {
      [SESSION_COOKIE_NAME]: sessionCookie,
      [CSRF_COOKIE_NAME]: csrfCookie,
    };

    // GET /api/persona returns initial defaults
    const getPersonaInitial = await app.inject({
      method: 'GET',
      url: '/api/persona',
      cookies: authCookies,
    });
    expect(getPersonaInitial.statusCode).toBe(200);
    expect(getPersonaInitial.json<{ persona: { ownerPresencePolicy: string } }>().persona.ownerPresencePolicy).toBe('shadow_notetaker');

    // PUT /api/persona updates profile
    const putPersona = await app.inject({
      method: 'PUT',
      url: '/api/persona',
      cookies: authCookies,
      headers: { [CSRF_HEADER_NAME]: csrfCookie },
      payload: {
        roleSummary: 'Engineering Lead for Pikapi',
        styleGuide: 'Direct, crisp, 1-2 sentences.',
        styleExamples: [{ context: 'Standup status', reply: 'Wrapped OAuth yesterday; testing today.' }],
        gmailAllowlist: ['eng-updates@company.com'],
        driveAllowlist: ['Engineering Docs'],
        ownerPresencePolicy: 'shadow_notetaker',
        dailyAutoJoinDefault: true,
      },
    });
    expect(putPersona.statusCode).toBe(200);
    const updatedPersona = putPersona.json<{
      persona: { roleSummary: string; styleExamples: Array<{ context: string; reply: string }> };
    }>().persona;
    expect(updatedPersona.roleSummary).toBe('Engineering Lead for Pikapi');
    expect(updatedPersona.styleExamples).toHaveLength(1);

    // PUT /api/persona/never-disclose & GET /api/persona/never-disclose
    const putRules = await app.inject({
      method: 'PUT',
      url: '/api/persona/never-disclose',
      cookies: authCookies,
      headers: { [CSRF_HEADER_NAME]: csrfCookie },
      payload: { rules: ['Project Falcon', 'compensation'] },
    });
    expect(putRules.statusCode).toBe(200);
    expect(putRules.json<{ rules: string[] }>().rules).toEqual(['Project Falcon', 'compensation']);

    const getRules = await app.inject({
      method: 'GET',
      url: '/api/persona/never-disclose',
      cookies: authCookies,
    });
    expect(getRules.statusCode).toBe(200);
    expect(getRules.json<{ rules: string[] }>().rules).toEqual(['Project Falcon', 'compensation']);

    // PUT /api/persona/daily-note updates currentFocus AND indexes daily_note doc
    const dailyNote = await app.inject({
      method: 'PUT',
      url: '/api/persona/daily-note',
      cookies: authCookies,
      headers: { [CSRF_HEADER_NAME]: csrfCookie },
      payload: { note: 'Finishing Pikapi hybrid RAG and Project Falcon review today.' },
    });
    expect(dailyNote.statusCode).toBe(200);
    expect(dailyNote.json<{ persona: { currentFocus: string }; document: { sourceType: string } }>().persona.currentFocus).toBe(
      'Finishing Pikapi hybrid RAG and Project Falcon review today.',
    );
    expect(dailyNote.json<{ document: { sourceType: string } }>().document.sourceType).toBe('daily_note');

    // POST /api/context/documents (one internal_only, one restricted)
    const createAllowedDoc = await app.inject({
      method: 'POST',
      url: '/api/context/documents',
      cookies: authCookies,
      headers: { [CSRF_HEADER_NAME]: csrfCookie },
      payload: {
        title: 'OAuth Migration Notes',
        content: 'OAuth migration is complete on staging and integration tests run today.',
        sensitivity: 'internal_only',
      },
    });
    expect(createAllowedDoc.statusCode).toBe(201);
    const allowedDocId = createAllowedDoc.json<{ document: { id: string } }>().document.id;

    const createRestrictedDoc = await app.inject({
      method: 'POST',
      url: '/api/context/documents',
      cookies: authCookies,
      headers: { [CSRF_HEADER_NAME]: csrfCookie },
      payload: {
        title: 'HR Confidential Memo',
        content: 'Restricted HR compensation bands and confidential severance plan.',
        sensitivity: 'restricted',
      },
    });
    expect(createRestrictedDoc.statusCode).toBe(201);

    // GET /api/context/documents lists all 3 docs (daily_note + 2 manual)
    const listDocs = await app.inject({
      method: 'GET',
      url: '/api/context/documents',
      cookies: authCookies,
    });
    expect(listDocs.statusCode).toBe(200);
    expect(listDocs.json<{ documents: unknown[] }>().documents).toHaveLength(3);

    // POST /api/context/search excludes restricted doc and redacts never-disclose terms
    const searchRes = await app.inject({
      method: 'POST',
      url: '/api/context/search',
      cookies: authCookies,
      headers: { [CSRF_HEADER_NAME]: csrfCookie },
      payload: {
        query: 'Pikapi RAG OAuth HR compensation',
        liveCall: true,
      },
    });
    expect(searchRes.statusCode).toBe(200);
    const searchBody = searchRes.json<{
      results: Array<{ sensitivity: string; content: string }>;
      redactedRulesMatched: string[];
    }>();
    expect(searchBody.results.every((r) => r.sensitivity !== 'restricted')).toBe(true);
    expect(searchBody.results.some((r) => r.content.includes('[REDACTED]'))).toBe(true);
    expect(searchBody.results.some((r) => r.content.includes('Project Falcon'))).toBe(false);
    expect(searchBody.redactedRulesMatched).toContain('Project Falcon');

    // DELETE /api/context/documents/:id
    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/context/documents/${allowedDocId}`,
      cookies: authCookies,
      headers: { [CSRF_HEADER_NAME]: csrfCookie },
    });
    expect(deleteRes.statusCode).toBe(200);
    expect(deleteRes.json<{ deleted: boolean }>().deleted).toBe(true);

    // Deleting again returns 404
    const deleteMissing = await app.inject({
      method: 'DELETE',
      url: `/api/context/documents/${allowedDocId}`,
      cookies: authCookies,
      headers: { [CSRF_HEADER_NAME]: csrfCookie },
    });
    expect(deleteMissing.statusCode).toBe(404);

    // Invalid UUID returns 400
    const deleteInvalid = await app.inject({
      method: 'DELETE',
      url: '/api/context/documents/not-a-uuid',
      cookies: authCookies,
      headers: { [CSRF_HEADER_NAME]: csrfCookie },
    });
    expect(deleteInvalid.statusCode).toBe(400);

    await app.close();
  });
});
