'use client';

import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FilePlus2,
  FolderLock,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Trash2,
  UserCog,
  Volume2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { SensitivityBadge } from '@/components/StatusBadges';
import { apiClient, ApiClientError } from '@/lib/api-client';
import {
  FISH_AUDIO_VOICE_PRESETS,
  type ContextDocumentItem,
  type ContextSearchResponse,
  type GoogleOAuthStatus,
  type OwnerPresencePolicy,
  type SensitivityLevel,
  type StyleExample,
  type WorkspaceContextSyncResponse,
} from '@/lib/types';
import { isSafeHttpUrl } from '@/lib/validation';

const MAX_DOC_TITLE_LENGTH = 300;
const MAX_DOC_CONTENT_LENGTH = 200_000;

interface PersonaSnapshot {
  roleSummary: string;
  currentFocus: string;
  styleGuide: string;
  styleExamples: StyleExample[];
  voiceId: string | null;
  ownerPresencePolicy: OwnerPresencePolicy;
  dailyAutoJoinDefault: boolean;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function VaultView() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Persona state
  const [roleSummary, setRoleSummary] = useState('');
  const [currentFocus, setCurrentFocus] = useState('');
  const [styleGuide, setStyleGuide] = useState('');
  const [styleExamples, setStyleExamples] = useState<StyleExample[]>([]);
  const [voiceMode, setVoiceMode] = useState<'preset' | 'custom'>('preset');
  const [voiceId, setVoiceId] = useState('kunal-default');
  const [ownerPresencePolicy, setOwnerPresencePolicy] =
    useState<OwnerPresencePolicy>('shadow_notetaker');
  const [dailyAutoJoinDefault, setDailyAutoJoinDefault] = useState(true);
  const [savedPersona, setSavedPersona] = useState<PersonaSnapshot | null>(null);
  const [personaSaving, setPersonaSaving] = useState(false);
  const [personaFeedback, setPersonaFeedback] = useState<string | null>(null);
  const [personaError, setPersonaError] = useState<string | null>(null);

  // Never-Disclose Boundaries
  const [neverDiscloseRules, setNeverDiscloseRules] = useState<string[]>([]);
  const [savedNeverDiscloseRules, setSavedNeverDiscloseRules] = useState<string[]>([]);
  const [newRuleInput, setNewRuleInput] = useState('');
  const [rulesSaving, setRulesSaving] = useState(false);
  const [rulesFeedback, setRulesFeedback] = useState<string | null>(null);
  const [rulesError, setRulesError] = useState<string | null>(null);

  // Google Workspace & Allowlists
  const [oauthStatus, setOauthStatus] = useState<GoogleOAuthStatus | null>(null);
  const [oauthBusy, setOauthBusy] = useState(false);
  const [gmailAllowlist, setGmailAllowlist] = useState<string[]>([]);
  const [driveAllowlist, setDriveAllowlist] = useState<string[]>([]);
  const [savedGmailAllowlist, setSavedGmailAllowlist] = useState<string[]>([]);
  const [savedDriveAllowlist, setSavedDriveAllowlist] = useState<string[]>([]);
  const [newGmailRule, setNewGmailRule] = useState('');
  const [newDriveRule, setNewDriveRule] = useState('');
  const [allowlistsSaving, setAllowlistsSaving] = useState(false);
  const [allowlistFeedback, setAllowlistFeedback] = useState<string | null>(null);
  const [allowlistError, setAllowlistError] = useState<string | null>(null);
  const [syncingWorkspace, setSyncingWorkspace] = useState(false);
  const [syncStats, setSyncStats] = useState<WorkspaceContextSyncResponse | null>(null);

  // Context Documents + Search/Filter + Collapsible Add Form
  const [documents, setDocuments] = useState<ContextDocumentItem[]>([]);
  const [docSearch, setDocSearch] = useState('');
  const [docSourceFilter, setDocSourceFilter] = useState<string>('ALL');
  const [addDocExpanded, setAddDocExpanded] = useState(false);
  const [docTitle, setDocTitle] = useState('');
  const [docContent, setDocContent] = useState('');
  const [docSensitivity, setDocSensitivity] = useState<SensitivityLevel>('internal_only');
  const [docSaving, setDocSaving] = useState(false);
  const [docFeedback, setDocFeedback] = useState<string | null>(null);
  const [docError, setDocError] = useState<string | null>(null);
  const [confirmDeleteDocId, setConfirmDeleteDocId] = useState<string | null>(null);
  const [deletingDocId, setDeletingDocId] = useState<string | null>(null);

  // Hybrid RAG Tester
  const [ragQuery, setRagQuery] = useState('');
  const [ragLiveCall, setRagLiveCall] = useState(true);
  const [ragSearching, setRagSearching] = useState(false);
  const [ragResults, setRagResults] = useState<ContextSearchResponse | null>(null);
  const [ragError, setRagError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [personaRes, rulesRes, allowlistsRes, docsRes, oauthRes] = await Promise.all([
        apiClient.getPersona(),
        apiClient.getNeverDisclose(),
        apiClient.getWorkspaceAllowlists(),
        apiClient.listContextDocuments({ limit: 100 }),
        apiClient.getGoogleOAuthStatus().catch(() => null),
      ]);

      const p = personaRes.persona;
      setRoleSummary(p.roleSummary);
      setCurrentFocus(p.currentFocus);
      setStyleGuide(p.styleGuide);
      setStyleExamples(p.styleExamples);

      const currentVoice = p.voiceId ?? '';
      const matchesPreset = FISH_AUDIO_VOICE_PRESETS.some((preset) => preset.id === currentVoice);
      if (!currentVoice || matchesPreset) {
        setVoiceMode('preset');
        setVoiceId(currentVoice || 'kunal-default');
      } else {
        setVoiceMode('custom');
        setVoiceId(currentVoice);
      }

      setOwnerPresencePolicy(p.ownerPresencePolicy);
      setDailyAutoJoinDefault(p.dailyAutoJoinDefault);
      setSavedPersona({
        roleSummary: p.roleSummary,
        currentFocus: p.currentFocus,
        styleGuide: p.styleGuide,
        styleExamples: p.styleExamples,
        voiceId: p.voiceId ?? null,
        ownerPresencePolicy: p.ownerPresencePolicy,
        dailyAutoJoinDefault: p.dailyAutoJoinDefault,
      });

      setNeverDiscloseRules(rulesRes.rules);
      setSavedNeverDiscloseRules(rulesRes.rules);
      setGmailAllowlist(allowlistsRes.gmailAllowlist);
      setDriveAllowlist(allowlistsRes.driveAllowlist);
      setSavedGmailAllowlist(allowlistsRes.gmailAllowlist);
      setSavedDriveAllowlist(allowlistsRes.driveAllowlist);
      setDocuments(docsRes.documents);
      setOauthStatus(oauthRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Context Vault');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const resolvedVoiceId = useMemo(
    () => (voiceId === 'kunal-default' || voiceId.trim().length === 0 ? null : voiceId.trim()),
    [voiceId],
  );

  const personaHasUnsavedChanges = useMemo(() => {
    if (!savedPersona) return false;
    return (
      roleSummary !== savedPersona.roleSummary ||
      currentFocus !== savedPersona.currentFocus ||
      styleGuide !== savedPersona.styleGuide ||
      resolvedVoiceId !== savedPersona.voiceId ||
      ownerPresencePolicy !== savedPersona.ownerPresencePolicy ||
      dailyAutoJoinDefault !== savedPersona.dailyAutoJoinDefault ||
      JSON.stringify(styleExamples) !== JSON.stringify(savedPersona.styleExamples)
    );
  }, [
    currentFocus,
    dailyAutoJoinDefault,
    ownerPresencePolicy,
    resolvedVoiceId,
    roleSummary,
    savedPersona,
    styleExamples,
    styleGuide,
  ]);

  const rulesHaveUnsavedChanges = useMemo(
    () => !stringArraysEqual(neverDiscloseRules, savedNeverDiscloseRules),
    [neverDiscloseRules, savedNeverDiscloseRules],
  );

  const allowlistsHaveUnsavedChanges = useMemo(
    () =>
      !stringArraysEqual(gmailAllowlist, savedGmailAllowlist) ||
      !stringArraysEqual(driveAllowlist, savedDriveAllowlist),
    [driveAllowlist, gmailAllowlist, savedDriveAllowlist, savedGmailAllowlist],
  );

  const filteredDocuments = useMemo(() => {
    const q = docSearch.trim().toLowerCase();
    return documents.filter((doc) => {
      if (docSourceFilter !== 'ALL' && doc.sourceType !== docSourceFilter) return false;
      if (!q) return true;
      return (
        doc.title.toLowerCase().includes(q) ||
        doc.sourceType.toLowerCase().includes(q) ||
        doc.sensitivity.toLowerCase().includes(q)
      );
    });
  }, [docSearch, docSourceFilter, documents]);

  const handleSavePersona = async (e: React.FormEvent) => {
    e.preventDefault();
    if (personaSaving) return;
    setPersonaSaving(true);
    setPersonaFeedback(null);
    setPersonaError(null);
    try {
      const cleanedExamples = styleExamples.filter(
        (ex) => ex.context.trim().length > 0 && ex.reply.trim().length > 0,
      );

      await apiClient.updatePersona({
        roleSummary,
        currentFocus,
        styleGuide,
        styleExamples: cleanedExamples,
        voiceId: resolvedVoiceId,
        ownerPresencePolicy,
        dailyAutoJoinDefault,
      });
      setStyleExamples(cleanedExamples);
      setSavedPersona({
        roleSummary,
        currentFocus,
        styleGuide,
        styleExamples: cleanedExamples,
        voiceId: resolvedVoiceId,
        ownerPresencePolicy,
        dailyAutoJoinDefault,
      });
      setPersonaFeedback('Persona settings saved');
    } catch (err) {
      setPersonaError(err instanceof Error ? err.message : 'Failed to save persona');
    } finally {
      setPersonaSaving(false);
    }
  };

  const handleSaveNeverDisclose = async () => {
    if (rulesSaving) return;
    setRulesSaving(true);
    setRulesFeedback(null);
    setRulesError(null);
    try {
      const pendingDraft = newRuleInput.trim();
      const merged =
        pendingDraft && !neverDiscloseRules.includes(pendingDraft)
          ? [...neverDiscloseRules, pendingDraft]
          : neverDiscloseRules;
      const cleaned = merged.map((r) => r.trim()).filter(Boolean);
      const res = await apiClient.updateNeverDisclose(cleaned);
      setNeverDiscloseRules(res.rules);
      setSavedNeverDiscloseRules(res.rules);
      if (pendingDraft) setNewRuleInput('');
      setRulesFeedback(`Saved ${res.rules.length} never-disclose rule(s)`);
    } catch (err) {
      setRulesError(err instanceof Error ? err.message : 'Failed to save never-disclose rules');
    } finally {
      setRulesSaving(false);
    }
  };

  const handleAddRule = () => {
    const trimmed = newRuleInput.trim();
    if (!trimmed) return;
    setRulesFeedback(null);
    setRulesError(null);
    if (!neverDiscloseRules.includes(trimmed)) {
      setNeverDiscloseRules((prev) => [...prev, trimmed]);
    }
    setNewRuleInput('');
  };

  const handleAddGmailEntry = () => {
    const t = newGmailRule.trim();
    if (t && !gmailAllowlist.includes(t)) {
      setGmailAllowlist((prev) => [...prev, t]);
      setAllowlistFeedback(null);
    }
    setNewGmailRule('');
  };

  const handleAddDriveEntry = () => {
    const t = newDriveRule.trim();
    if (t && !driveAllowlist.includes(t)) {
      setDriveAllowlist((prev) => [...prev, t]);
      setAllowlistFeedback(null);
    }
    setNewDriveRule('');
  };

  const handleConnectOAuth = async () => {
    if (oauthBusy) return;
    setOauthBusy(true);
    setAllowlistError(null);
    try {
      const res = await apiClient.connectGoogleOAuth();
      if (!isSafeHttpUrl(res.authUrl)) {
        setAllowlistError('Received an invalid Google OAuth redirect URL.');
        return;
      }
      window.location.assign(res.authUrl);
    } catch (err) {
      setAllowlistError(err instanceof Error ? err.message : 'Failed to start Google OAuth');
    } finally {
      setOauthBusy(false);
    }
  };

  const handleDisconnectOAuth = async () => {
    if (oauthBusy) return;
    setOauthBusy(true);
    setAllowlistError(null);
    try {
      await apiClient.disconnectGoogleOAuth();
      await loadAll();
    } catch (err) {
      setAllowlistError(
        err instanceof Error ? err.message : 'Failed to disconnect Google Workspace OAuth',
      );
    } finally {
      setOauthBusy(false);
    }
  };

  const handleSaveAllowlists = async () => {
    if (allowlistsSaving) return;
    setAllowlistsSaving(true);
    setAllowlistFeedback(null);
    setAllowlistError(null);
    try {
      const res = await apiClient.updateWorkspaceAllowlists({
        gmailAllowlist,
        driveAllowlist,
      });
      setGmailAllowlist(res.gmailAllowlist);
      setDriveAllowlist(res.driveAllowlist);
      setSavedGmailAllowlist(res.gmailAllowlist);
      setSavedDriveAllowlist(res.driveAllowlist);
      setAllowlistFeedback('Workspace allowlists updated');
    } catch (err) {
      setAllowlistError(err instanceof Error ? err.message : 'Failed to save allowlists');
    } finally {
      setAllowlistsSaving(false);
    }
  };

  const handleSyncWorkspace = async () => {
    if (syncingWorkspace) return;
    setSyncingWorkspace(true);
    setAllowlistError(null);
    try {
      const res = await apiClient.syncWorkspaceContext();
      setSyncStats(res);
      const docs = await apiClient.listContextDocuments({ limit: 100 });
      setDocuments(docs.documents);
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'NEEDS_AUTH') {
        setAllowlistError('Google Workspace OAuth needs authentication before syncing context.');
      } else {
        setAllowlistError(err instanceof Error ? err.message : 'Workspace context sync failed');
      }
    } finally {
      setSyncingWorkspace(false);
    }
  };

  const handleAddDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedTitle = docTitle.trim();
    const trimmedContent = docContent.trim();
    if (!trimmedTitle || !trimmedContent || docSaving) return;
    if (trimmedTitle.length > MAX_DOC_TITLE_LENGTH) {
      setDocError(`Title must be ${MAX_DOC_TITLE_LENGTH} characters or fewer.`);
      return;
    }
    if (trimmedContent.length > MAX_DOC_CONTENT_LENGTH) {
      setDocError(
        `Content must be ${MAX_DOC_CONTENT_LENGTH.toLocaleString()} characters or fewer.`,
      );
      return;
    }
    setDocSaving(true);
    setDocFeedback(null);
    setDocError(null);
    try {
      const res = await apiClient.createContextDocument({
        title: trimmedTitle,
        content: trimmedContent,
        sensitivity: docSensitivity,
        sourceType: 'vault',
      });
      setDocuments((prev) => [res.document, ...prev]);
      setDocTitle('');
      setDocContent('');
      setAddDocExpanded(false);
      setDocFeedback(
        `Indexed "${res.document.title}" (${res.chunksCount} chunk${res.chunksCount === 1 ? '' : 's'})`,
      );
    } catch (err) {
      setDocError(err instanceof Error ? err.message : 'Failed to index document');
    } finally {
      setDocSaving(false);
    }
  };

  const handleDeleteDocument = async (id: string) => {
    if (deletingDocId) return;
    setDeletingDocId(id);
    setDocError(null);
    try {
      await apiClient.deleteContextDocument(id);
      setDocuments((prev) => prev.filter((d) => d.id !== id));
      setConfirmDeleteDocId(null);
    } catch (err) {
      setDocError(err instanceof Error ? err.message : 'Failed to delete document');
    } finally {
      setDeletingDocId(null);
    }
  };

  const handleSearchContext = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = ragQuery.trim();
    if (!q || ragSearching) return;
    setRagSearching(true);
    setRagError(null);
    try {
      const res = await apiClient.searchContext({
        query: q,
        liveCall: ragLiveCall,
        limit: 8,
      });
      setRagResults(res);
    } catch (err) {
      setRagError(err instanceof Error ? err.message : 'Hybrid RAG search failed');
    } finally {
      setRagSearching(false);
    }
  };

  if (loading) {
    return (
      <div className="rounded-[2px] border border-[#222222] bg-[#181818] p-8 text-center font-mono text-xs text-[#888888]">
        Loading Context Vault &amp; Guardrails…
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[26px] font-medium leading-[1.15] tracking-[-0.02em] text-white">
            Context Vault &amp; Guardrails
          </h1>
          <p className="mt-1 text-xs text-[#888888]">
            Delegate persona, voice model, redaction boundaries, and indexed knowledge sources.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
          <span className="rounded-[2px] border border-[#222222] bg-[#181818] px-2.5 py-1 text-[#a8a8a8]">
            DOCS: <strong className="text-white">{documents.length}</strong>
          </span>
          <span className="rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-2.5 py-1 text-[#e5484d]">
            GUARDRAILS: {neverDiscloseRules.length}
          </span>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-[2px] border border-[#e5484d]/40 bg-[#181818] px-4 py-3 text-xs text-[#e5484d]"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="h-8 rounded-[2px] border border-[#333333] bg-[#222222] px-3 text-xs font-medium text-white hover:bg-[#2a2a2a]"
          >
            Retry
          </button>
        </div>
      ) : null}

      {/* Row 1: Persona & Voice + Boundaries & Workspace Allowlists */}
      <div className="grid gap-5 lg:grid-cols-2">
        {/* Delegate Persona & Voice */}
        <section className="rounded-[2px] border border-[#222222] bg-[#181818] p-5">
          <form onSubmit={(e) => void handleSavePersona(e)} className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#222222] pb-3">
              <h2 className="flex items-center gap-2 text-sm font-medium text-white">
                <UserCog className="h-4 w-4 text-[#888888]" aria-hidden="true" />
                Delegate Persona &amp; Voice
              </h2>
              <div className="flex items-center gap-2">
                {personaHasUnsavedChanges ? (
                  <span className="rounded-[2px] border border-[#c99738]/35 bg-[#181818] px-2 py-0.5 text-[11px] font-medium text-[#c99738]">
                    Unsaved changes
                  </span>
                ) : null}
                {personaFeedback ? (
                  <span
                    role="status"
                    className="inline-flex items-center gap-1 font-mono text-[11px] text-white"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 text-[#4d6bff]" aria-hidden="true" />
                    {personaFeedback}
                  </span>
                ) : null}
              </div>
            </div>

            {personaError ? (
              <div
                role="alert"
                className="rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-3 py-2 text-xs text-[#e5484d]"
              >
                {personaError}
              </div>
            ) : null}

            <div>
              <label htmlFor="role-summary" className="mb-1.5 block text-xs font-medium text-[#a8a8a8]">
                Role Summary
              </label>
              <textarea
                id="role-summary"
                rows={2}
                maxLength={10_000}
                value={roleSummary}
                onChange={(e) => {
                  setRoleSummary(e.target.value);
                  if (personaFeedback) setPersonaFeedback(null);
                }}
                placeholder="Staff Backend Engineer leading auth, API reliability, and platform infra."
                className="w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 py-2 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="current-focus"
                className="mb-1.5 block text-xs font-medium text-[#a8a8a8]"
              >
                Current Focus
              </label>
              <textarea
                id="current-focus"
                rows={2}
                maxLength={10_000}
                value={currentFocus}
                onChange={(e) => {
                  setCurrentFocus(e.target.value);
                  if (personaFeedback) setPersonaFeedback(null);
                }}
                placeholder="Shipping OAuth integration tests and production release cutover."
                className="w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 py-2 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="style-guide" className="mb-1.5 block text-xs font-medium text-[#a8a8a8]">
                Communication Style Guide
              </label>
              <textarea
                id="style-guide"
                rows={2}
                maxLength={10_000}
                value={styleGuide}
                onChange={(e) => {
                  setStyleGuide(e.target.value);
                  if (personaFeedback) setPersonaFeedback(null);
                }}
                placeholder="Crisp, direct, 1–3 sentences max. Speak clearly as my delegate without filler."
                className="w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 py-2 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
              />
            </div>

            {/* Interactive Style Examples */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-[#a8a8a8]">Style Examples</span>
                <button
                  type="button"
                  onClick={() => {
                    setStyleExamples((prev) => [...prev, { context: '', reply: '' }]);
                    if (personaFeedback) setPersonaFeedback(null);
                  }}
                  className="inline-flex h-7 items-center gap-1 rounded-[2px] border border-[#333333] bg-[#222222] px-2.5 text-[11px] font-medium text-white hover:bg-[#2a2a2a]"
                >
                  <Plus className="h-3 w-3" aria-hidden="true" />
                  Add Example
                </button>
              </div>
              {styleExamples.map((ex, idx) => (
                <div
                  key={idx}
                  className="space-y-2 rounded-[2px] border border-[#222222] bg-[#0f0f0f] p-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[10px] text-[#888888]">EXAMPLE #{idx + 1}</span>
                    <button
                      type="button"
                      aria-label={`Remove style example ${idx + 1}`}
                      onClick={() => {
                        setStyleExamples((prev) => prev.filter((_, i) => i !== idx));
                        if (personaFeedback) setPersonaFeedback(null);
                      }}
                      className="rounded-[2px] p-0.5 text-[#666666] hover:text-[#e5484d]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <input
                    type="text"
                    aria-label={`Style example ${idx + 1} context`}
                    value={ex.context}
                    onChange={(e) => {
                      setStyleExamples((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, context: e.target.value } : item,
                        ),
                      );
                      if (personaFeedback) setPersonaFeedback(null);
                    }}
                    placeholder="Question / Context (e.g., Asked about OAuth status)"
                    className="h-9 w-full rounded-[2px] border border-[#2a2a2a] bg-[#181818] px-2.5 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
                  />
                  <input
                    type="text"
                    aria-label={`Style example ${idx + 1} reply`}
                    value={ex.reply}
                    onChange={(e) => {
                      setStyleExamples((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, reply: e.target.value } : item,
                        ),
                      );
                      if (personaFeedback) setPersonaFeedback(null);
                    }}
                    placeholder="Ideal delegate reply in your voice"
                    className="h-9 w-full rounded-[2px] border border-[#2a2a2a] bg-[#181818] px-2.5 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
                  />
                </div>
              ))}
            </div>

            {/* Fish Audio Voice ID Selector */}
            <div className="space-y-2.5 rounded-[2px] border border-[#222222] bg-[#0f0f0f] p-3">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="fish-voice-control"
                  className="flex items-center gap-1.5 text-xs font-medium text-[#a8a8a8]"
                >
                  <Volume2 className="h-3.5 w-3.5 text-[#888888]" aria-hidden="true" />
                  Fish Audio Voice ID
                </label>
                <div className="inline-flex rounded-[2px] border border-[#222222] bg-[#181818] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => {
                      setVoiceMode('preset');
                      const isKnownPreset = FISH_AUDIO_VOICE_PRESETS.some(
                        (preset) => preset.id === voiceId,
                      );
                      if (!isKnownPreset) {
                        setVoiceId('kunal-default');
                      }
                    }}
                    className={`rounded-[2px] px-2 py-0.5 font-medium ${
                      voiceMode === 'preset' ? 'bg-[#222222] text-white' : 'text-[#888888]'
                    }`}
                  >
                    Presets
                  </button>
                  <button
                    type="button"
                    onClick={() => setVoiceMode('custom')}
                    className={`rounded-[2px] px-2 py-0.5 font-medium ${
                      voiceMode === 'custom' ? 'bg-[#222222] text-white' : 'text-[#888888]'
                    }`}
                  >
                    Custom ID
                  </button>
                </div>
              </div>
              {voiceMode === 'preset' ? (
                <select
                  id="fish-voice-control"
                  aria-label="Fish Audio Voice Preset"
                  value={voiceId || 'kunal-default'}
                  onChange={(e) => {
                    setVoiceId(e.target.value);
                    if (personaFeedback) setPersonaFeedback(null);
                  }}
                  className="h-9 w-full rounded-[2px] border border-[#333333] bg-[#181818] px-3 text-xs text-white focus:border-[#4d6bff] focus:outline-none"
                >
                  {FISH_AUDIO_VOICE_PRESETS.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label} — {preset.description}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="fish-voice-control"
                  type="text"
                  value={voiceId === 'kunal-default' ? '' : voiceId}
                  onChange={(e) => {
                    setVoiceId(e.target.value);
                    if (personaFeedback) setPersonaFeedback(null);
                  }}
                  placeholder="Enter Fish Audio reference_id (UUID/hex)"
                  className="h-9 w-full rounded-[2px] border border-[#333333] bg-[#181818] px-3 font-mono text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
                />
              )}
            </div>

            {/* Owner Presence Policy & Daily Auto-Join Default */}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="owner-presence-policy"
                  className="mb-1.5 block text-xs font-medium text-[#a8a8a8]"
                >
                  When Kunal Joins Call
                </label>
                <select
                  id="owner-presence-policy"
                  value={ownerPresencePolicy}
                  onChange={(e) => {
                    setOwnerPresencePolicy(
                      e.target.value === 'auto_leave' ? 'auto_leave' : 'shadow_notetaker',
                    );
                    if (personaFeedback) setPersonaFeedback(null);
                  }}
                  className="h-10 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 text-xs text-white focus:border-[#4d6bff] focus:outline-none"
                >
                  <option value="shadow_notetaker">Silent Notetaker Only (Recommended)</option>
                  <option value="auto_leave">Auto-Leave Call Immediately</option>
                </select>
              </div>

              <label className="flex h-10 cursor-pointer items-center gap-2.5 self-end rounded-[2px] border border-[#222222] bg-[#0f0f0f] px-3 text-xs text-[#a8a8a8] hover:border-[#333333]">
                <input
                  type="checkbox"
                  checked={dailyAutoJoinDefault}
                  onChange={(e) => {
                    setDailyAutoJoinDefault(e.target.checked);
                    if (personaFeedback) setPersonaFeedback(null);
                  }}
                  className="h-4 w-4 rounded-[2px] border-[#333333] bg-[#181818] accent-[#0007cd]"
                />
                Default Auto-Join on Sync
              </label>
            </div>

            <button
              type="submit"
              disabled={personaSaving}
              className="h-10 w-full rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
            >
              {personaSaving ? 'Saving Persona…' : 'Save Persona Settings'}
            </button>
          </form>
        </section>

        {/* Right Stack: Never-Disclose Boundaries + Google Workspace & Allowlists */}
        <div className="space-y-5">
          {/* Never-Disclose Boundaries */}
          <section className="rounded-[2px] border border-[#e5484d]/35 bg-[#181818] p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#222222] pb-3">
              <h2 className="flex items-center gap-2 text-sm font-medium text-white">
                <ShieldAlert className="h-4 w-4 text-[#e5484d]" aria-hidden="true" />
                Never-Disclose Boundaries
              </h2>
              <div className="flex items-center gap-2">
                {rulesHaveUnsavedChanges ? (
                  <span
                    role="status"
                    className="inline-flex items-center gap-1 rounded-[2px] border border-[#c99738]/35 bg-[#181818] px-2 py-0.5 text-[11px] font-medium text-[#c99738]"
                  >
                    <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                    Unsaved changes
                  </span>
                ) : null}
                {rulesFeedback ? (
                  <span role="status" className="font-mono text-[11px] text-white">
                    {rulesFeedback}
                  </span>
                ) : null}
              </div>
            </div>

            <p className="mt-3 rounded-[2px] border border-[#e5484d]/25 bg-[#0f0f0f] p-2.5 text-xs leading-relaxed text-[#a8a8a8]">
              Security boundary: topics or keywords listed here are strictly redacted from live RAG
              retrieval and enforced in the Tier-3 guardrail prompt.
            </p>

            {rulesError ? (
              <div
                role="alert"
                className="mt-3 rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-3 py-2 text-xs text-[#e5484d]"
              >
                {rulesError}
              </div>
            ) : null}

            <div className="mt-3 flex gap-2">
              <input
                type="text"
                aria-label="New never-disclose rule"
                value={newRuleInput}
                onChange={(e) => setNewRuleInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddRule();
                  }
                }}
                placeholder="e.g., compensation, HR reviews, personal medical"
                className="h-9 flex-1 rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 text-xs text-white placeholder:text-[#666666] focus:border-[#e5484d] focus:outline-none"
              />
              <button
                type="button"
                onClick={handleAddRule}
                className="h-9 rounded-[2px] border border-[#333333] bg-[#222222] px-3 text-xs font-medium text-white hover:bg-[#2a2a2a]"
              >
                Add Rule
              </button>
            </div>

            <div className="mt-3 flex flex-wrap gap-1.5">
              {neverDiscloseRules.length === 0 ? (
                <span className="text-xs text-[#666666]">
                  No never-disclose rules configured yet.
                </span>
              ) : (
                neverDiscloseRules.map((rule) => (
                  <span
                    key={rule}
                    className="inline-flex items-center gap-1.5 rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-2.5 py-1 font-mono text-xs text-[#e5484d]"
                  >
                    {rule}
                    <button
                      type="button"
                      aria-label={`Remove rule ${rule}`}
                      onClick={() => {
                        setNeverDiscloseRules((prev) => prev.filter((r) => r !== rule));
                        setRulesFeedback(null);
                      }}
                      className="text-[#e5484d] hover:text-white"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))
              )}
            </div>

            {rulesHaveUnsavedChanges ? (
              <p className="mt-3 text-[11px] text-[#c99738]">
                Changes are staged locally — click <strong>Save Never-Disclose Rules</strong> to
                apply them to live calls.
              </p>
            ) : null}

            <button
              type="button"
              disabled={rulesSaving}
              onClick={() => void handleSaveNeverDisclose()}
              className={`mt-4 h-9 w-full rounded-[2px] border px-4 text-xs font-medium transition-colors disabled:opacity-50 ${
                rulesHaveUnsavedChanges
                  ? 'border-[#e5484d] bg-[#e5484d] text-white hover:bg-[#eb5e62]'
                  : 'border-[#e5484d]/35 bg-[#181818] text-[#e5484d] hover:bg-[#222222]'
              }`}
            >
              {rulesSaving ? 'Saving Boundaries…' : 'Save Never-Disclose Rules'}
            </button>
          </section>

          {/* Google Workspace & Allowlists */}
          <section className="space-y-4 rounded-[2px] border border-[#222222] bg-[#181818] p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#222222] pb-3">
              <div className="flex items-center gap-2">
                <h2 className="flex items-center gap-2 text-sm font-medium text-white">
                  <FolderLock className="h-4 w-4 text-[#888888]" aria-hidden="true" />
                  Google Workspace &amp; Allowlists
                </h2>
                {allowlistsHaveUnsavedChanges ? (
                  <span className="rounded-[2px] border border-[#c99738]/35 bg-[#181818] px-2 py-0.5 text-[11px] font-medium text-[#c99738]">
                    Unsaved changes
                  </span>
                ) : null}
              </div>
              {oauthStatus?.connected && !oauthStatus.needsAuth ? (
                <button
                  type="button"
                  disabled={oauthBusy}
                  onClick={() => void handleDisconnectOAuth()}
                  className="h-7 rounded-[2px] border border-[#333333] bg-[#222222] px-2.5 text-xs font-medium text-[#a8a8a8] hover:text-white disabled:opacity-50"
                >
                  {oauthBusy ? 'Disconnecting…' : 'Disconnect OAuth'}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={oauthBusy}
                  onClick={() => void handleConnectOAuth()}
                  className="h-7 rounded-[2px] bg-[#0007cd] px-2.5 text-xs font-medium text-white hover:bg-[#0c14e6] disabled:opacity-50"
                >
                  {oauthBusy ? 'Connecting…' : 'Connect Google Workspace'}
                </button>
              )}
            </div>

            {allowlistError ? (
              <div
                role="alert"
                className="rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-3 py-2 text-xs text-[#e5484d]"
              >
                {allowlistError}
              </div>
            ) : null}

            <div className="space-y-2">
              <label
                htmlFor="gmail-allowlist-input"
                className="block text-xs font-medium text-[#a8a8a8]"
              >
                Gmail Allowlist (labels, senders, or queries)
              </label>
              <div className="flex gap-2">
                <input
                  id="gmail-allowlist-input"
                  type="text"
                  value={newGmailRule}
                  onChange={(e) => setNewGmailRule(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddGmailEntry();
                    }
                  }}
                  placeholder="e.g., label:engineering or from:priya@company.com"
                  className="h-9 flex-1 rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 font-mono text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleAddGmailEntry}
                  className="h-9 rounded-[2px] border border-[#333333] bg-[#222222] px-3 text-xs font-medium text-white hover:bg-[#2a2a2a]"
                >
                  Add
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {gmailAllowlist.map((entry) => (
                  <span
                    key={entry}
                    className="inline-flex items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-2 py-0.5 font-mono text-xs text-[#a8a8a8]"
                  >
                    {entry}
                    <button
                      type="button"
                      aria-label={`Remove Gmail allowlist entry ${entry}`}
                      onClick={() => {
                        setGmailAllowlist((prev) => prev.filter((item) => item !== entry));
                        setAllowlistFeedback(null);
                      }}
                    >
                      <X className="h-3 w-3 text-[#666666] hover:text-[#e5484d]" />
                    </button>
                  </span>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <label
                htmlFor="drive-allowlist-input"
                className="block text-xs font-medium text-[#a8a8a8]"
              >
                Drive Allowlist (folder IDs, file IDs, or name filters)
              </label>
              <div className="flex gap-2">
                <input
                  id="drive-allowlist-input"
                  type="text"
                  value={newDriveRule}
                  onChange={(e) => setNewDriveRule(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddDriveEntry();
                    }
                  }}
                  placeholder="e.g., folder:1AbCdEf... or file:1XyZ..."
                  className="h-9 flex-1 rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 font-mono text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleAddDriveEntry}
                  className="h-9 rounded-[2px] border border-[#333333] bg-[#222222] px-3 text-xs font-medium text-white hover:bg-[#2a2a2a]"
                >
                  Add
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {driveAllowlist.map((entry) => (
                  <span
                    key={entry}
                    className="inline-flex items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-2 py-0.5 font-mono text-xs text-[#a8a8a8]"
                  >
                    {entry}
                    <button
                      type="button"
                      aria-label={`Remove Drive allowlist entry ${entry}`}
                      onClick={() => {
                        setDriveAllowlist((prev) => prev.filter((item) => item !== entry));
                        setAllowlistFeedback(null);
                      }}
                    >
                      <X className="h-3 w-3 text-[#666666] hover:text-[#e5484d]" />
                    </button>
                  </span>
                ))}
              </div>
            </div>

            {allowlistFeedback ? (
              <div role="status" className="font-mono text-[11px] text-white">
                {allowlistFeedback}
              </div>
            ) : null}

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={allowlistsSaving}
                onClick={() => void handleSaveAllowlists()}
                className="h-9 flex-1 rounded-[2px] border border-[#333333] bg-[#222222] px-3 text-xs font-medium text-white hover:bg-[#2a2a2a] disabled:opacity-50"
              >
                {allowlistsSaving ? 'Saving…' : 'Save Allowlists'}
              </button>
              <button
                type="button"
                disabled={syncingWorkspace}
                onClick={() => void handleSyncWorkspace()}
                className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-[2px] bg-[#0007cd] px-3 text-xs font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${syncingWorkspace ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                {syncingWorkspace ? 'Syncing…' : 'Sync Workspace Context Now'}
              </button>
            </div>

            {syncStats ? (
              <div className="space-y-1 rounded-[2px] border border-[#222222] bg-[#000000] p-3 font-mono text-[11px] text-[#a8a8a8]">
                <div>
                  <span className="text-[#4d6bff]">gmail</span> indexed=
                  {syncStats.gmail.indexedCount} unchanged={syncStats.gmail.unchangedCount}{' '}
                  excluded={syncStats.gmail.excludedCount}
                </div>
                <div>
                  <span className="text-[#4d6bff]">drive</span> indexed=
                  {syncStats.drive.indexedCount} unchanged={syncStats.drive.unchangedCount}{' '}
                  excluded={syncStats.drive.excludedCount}
                </div>
              </div>
            ) : null}
          </section>
        </div>
      </div>

      {/* Row 2: Indexed Context Documents + Hybrid RAG Retrieval Tester */}
      <div className="grid gap-5 lg:grid-cols-2">
        {/* Indexed Documents & Manual Context */}
        <section className="space-y-4 rounded-[2px] border border-[#222222] bg-[#181818] p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#222222] pb-3">
            <h2 className="flex items-center gap-2 text-sm font-medium text-white">
              <FilePlus2 className="h-4 w-4 text-[#888888]" aria-hidden="true" />
              Context Documents ({documents.length})
            </h2>
            <button
              type="button"
              aria-expanded={addDocExpanded}
              onClick={() => setAddDocExpanded((prev) => !prev)}
              className="inline-flex h-8 items-center gap-1.5 rounded-[2px] bg-[#0007cd] px-3 text-xs font-medium text-white hover:bg-[#0c14e6]"
            >
              {addDocExpanded ? (
                <>
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                  Close Form
                </>
              ) : (
                <>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  Add Context
                </>
              )}
            </button>
          </div>

          {docError ? (
            <div
              role="alert"
              className="rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-3 py-2 text-xs text-[#e5484d]"
            >
              {docError}
            </div>
          ) : null}

          {docFeedback ? (
            <div role="status" className="font-mono text-[11px] text-white">
              {docFeedback}
            </div>
          ) : null}

          {addDocExpanded ? (
            <form
              onSubmit={(e) => void handleAddDocument(e)}
              className="space-y-3 rounded-[2px] border border-[#333333] bg-[#0f0f0f] p-3.5"
            >
              <div className="grid gap-2.5 sm:grid-cols-3">
                <input
                  type="text"
                  aria-label="Document title"
                  required
                  maxLength={MAX_DOC_TITLE_LENGTH}
                  value={docTitle}
                  onChange={(e) => {
                    setDocTitle(e.target.value);
                    if (docError) setDocError(null);
                  }}
                  placeholder="Document title"
                  className="h-9 rounded-[2px] border border-[#333333] bg-[#181818] px-3 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none sm:col-span-2"
                />
                <select
                  aria-label="Document sensitivity"
                  value={docSensitivity}
                  onChange={(e) => setDocSensitivity(e.target.value as SensitivityLevel)}
                  className="h-9 rounded-[2px] border border-[#333333] bg-[#181818] px-2.5 text-xs text-white focus:border-[#4d6bff] focus:outline-none"
                >
                  <option value="public_team">Public Team</option>
                  <option value="internal_only">Internal Only</option>
                  <option value="restricted">Restricted</option>
                </select>
              </div>
              <div>
                <textarea
                  aria-label="Document content"
                  rows={3}
                  required
                  maxLength={MAX_DOC_CONTENT_LENGTH}
                  value={docContent}
                  onChange={(e) => {
                    setDocContent(e.target.value);
                    if (docError) setDocError(null);
                  }}
                  placeholder="Paste project status, architecture notes, or private context…"
                  className="w-full rounded-[2px] border border-[#333333] bg-[#181818] px-3 py-2 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
                />
                {docContent.length > 0 ? (
                  <div className="mt-1 text-right font-mono text-[10px] text-[#666666]">
                    {docContent.length.toLocaleString()} / {MAX_DOC_CONTENT_LENGTH.toLocaleString()}{' '}
                    chars
                  </div>
                ) : null}
              </div>
              <button
                type="submit"
                disabled={docSaving || !docTitle.trim() || !docContent.trim()}
                className="h-9 w-full rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white hover:bg-[#0c14e6] disabled:opacity-50"
              >
                {docSaving ? 'Indexing Document…' : 'Add & Index Document'}
              </button>
            </form>
          ) : null}

          {/* Search & Source Filter */}
          <div className="flex flex-wrap gap-2">
            <div className="relative flex-1">
              <Search
                className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[#666666]"
                aria-hidden="true"
              />
              <input
                type="search"
                aria-label="Filter context documents"
                value={docSearch}
                onChange={(e) => setDocSearch(e.target.value)}
                placeholder="Filter documents…"
                className="h-9 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] pl-8 pr-3 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
              />
            </div>
            <select
              aria-label="Filter by source type"
              value={docSourceFilter}
              onChange={(e) => setDocSourceFilter(e.target.value)}
              className="h-9 rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-2.5 text-xs text-white focus:border-[#4d6bff] focus:outline-none"
            >
              <option value="ALL">All Sources</option>
              <option value="vault">Vault</option>
              <option value="gmail">Gmail</option>
              <option value="drive">Drive</option>
              <option value="daily_note">Daily Note</option>
              <option value="meeting_transcript">Transcript</option>
              <option value="meeting_summary">Summary</option>
            </select>
          </div>

          <div className="max-h-80 divide-y divide-[#222222] overflow-y-auto rounded-[2px] border border-[#222222] bg-[#0f0f0f]">
            {filteredDocuments.length === 0 ? (
              <p className="p-6 text-center font-mono text-xs text-[#666666]">
                {documents.length === 0
                  ? 'No context documents indexed yet.'
                  : 'No documents match your filter.'}
              </p>
            ) : (
              filteredDocuments.map((doc) => {
                const isConfirming = confirmDeleteDocId === doc.id;
                const isDeleting = deletingDocId === doc.id;
                return (
                  <div
                    key={doc.id}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5 transition-colors hover:bg-[#141414]"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-xs font-medium text-white">{doc.title}</span>
                        <SensitivityBadge sensitivity={doc.sensitivity} />
                        <span className="rounded-[2px] border border-[#222222] bg-[#181818] px-1.5 py-0.5 font-mono text-[10px] text-[#888888]">
                          {doc.sourceType}
                        </span>
                      </div>
                    </div>
                    {isConfirming ? (
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => void handleDeleteDocument(doc.id)}
                          className="h-7 rounded-[2px] bg-[#e5484d] px-2.5 text-[11px] font-medium text-white hover:bg-[#eb5e62] disabled:opacity-50"
                        >
                          {isDeleting ? 'Deleting…' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteDocId(null)}
                          className="h-7 rounded-[2px] border border-[#333333] bg-[#222222] px-2 text-[11px] text-[#a8a8a8] hover:text-white disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        aria-label={`Delete ${doc.title}`}
                        disabled={Boolean(deletingDocId)}
                        onClick={() => setConfirmDeleteDocId(doc.id)}
                        className="rounded-[2px] p-1 text-[#666666] hover:bg-[#222222] hover:text-[#e5484d] disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Hybrid RAG Retrieval Tester */}
        <section className="space-y-4 rounded-[2px] border border-[#222222] bg-[#181818] p-5">
          <div className="flex items-center justify-between border-b border-[#222222] pb-3">
            <h2 className="flex items-center gap-2 text-sm font-medium text-white">
              <Database className="h-4 w-4 text-[#888888]" aria-hidden="true" />
              Hybrid RAG Retrieval Tester
            </h2>
            <span className="font-mono text-[10px] text-[#888888]">PGVECTOR + BM25</span>
          </div>
          <p className="text-xs leading-relaxed text-[#888888]">
            Inspect Reciprocal Rank Fusion (RRF) hits and verify live-call restricted firewall
            filtering.
          </p>

          {ragError ? (
            <div
              role="alert"
              className="rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-3 py-2 text-xs text-[#e5484d]"
            >
              {ragError}
            </div>
          ) : null}

          <form onSubmit={(e) => void handleSearchContext(e)} className="space-y-3">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-3 top-3 h-3.5 w-3.5 text-[#666666]"
                aria-hidden="true"
              />
              <input
                type="text"
                aria-label="Hybrid RAG search query"
                maxLength={2000}
                value={ragQuery}
                onChange={(e) => setRagQuery(e.target.value)}
                placeholder="Query e.g., What is the status of OAuth migration?"
                className="h-10 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] pl-9 pr-3 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-[#a8a8a8]">
                <input
                  type="checkbox"
                  checked={ragLiveCall}
                  onChange={(e) => setRagLiveCall(e.target.checked)}
                  className="h-4 w-4 rounded-[2px] border-[#333333] bg-[#0f0f0f] accent-[#0007cd]"
                />
                Simulate Live Call Firewall (blocks restricted)
              </label>
              <button
                type="submit"
                disabled={ragSearching || !ragQuery.trim()}
                className="h-9 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
              >
                {ragSearching ? 'Searching…' : 'Run Search'}
              </button>
            </div>
          </form>

          {ragResults ? (
            <div className="space-y-3 rounded-[2px] border border-[#222222] bg-[#000000] p-3.5">
              <div className="flex flex-wrap items-center gap-3 border-b border-[#1a1a1a] pb-2 font-mono text-[11px] text-[#888888]">
                <span className="text-white">{ragResults.results.length} hit(s)</span>
                <span>Dropped restricted: {ragResults.droppedRestrictedCount}</span>
                {ragResults.redactedRulesMatched.length > 0 ? (
                  <span className="text-[#e5484d]">
                    Redacted rules matched: {ragResults.redactedRulesMatched.join(', ')}
                  </span>
                ) : null}
              </div>

              <div className="max-h-72 space-y-2 overflow-y-auto">
                {ragResults.results.length === 0 ? (
                  <p className="py-4 text-center font-mono text-xs text-[#666666]">
                    No matching chunks returned for this query.
                  </p>
                ) : (
                  ragResults.results.map((hit) => (
                    <div
                      key={hit.chunkId}
                      className="rounded-[2px] border border-[#222222] bg-[#0f0f0f] p-3 text-xs"
                    >
                      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <SensitivityBadge sensitivity={hit.sensitivity} />
                          <span className="rounded-[2px] border border-[#222222] bg-[#181818] px-1.5 py-0.5 font-mono text-[10px] text-[#888888]">
                            {hit.sourceType}
                          </span>
                        </div>
                        <span className="font-mono text-[11px] text-[#4d6bff]">
                          RRF {hit.rrfScore.toFixed(4)}
                          {hit.vectorRank !== null ? ` · vec#${hit.vectorRank}` : ''}
                          {hit.bm25Rank !== null ? ` · bm25#${hit.bm25Rank}` : ''}
                        </span>
                      </div>
                      <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-[#d4d4d4]">
                        {hit.content}
                      </p>
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
