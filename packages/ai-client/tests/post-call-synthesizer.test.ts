import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SYNTHESIS_MODEL,
  DEFAULT_SYNTHESIS_TIMEOUT_MS,
  PostCallSynthesizer,
  SynthesizedMeetingOutputSchema,
  extractJsonString,
  parseJsonObjectFromLlm,
  repairTruncatedJson,
  type ChatCompletionRequest,
  type SynthesisAgentTurn,
  type SynthesisMeetingInput,
  type SynthesisTranscriptSegment,
} from '../src/index.js';

function createSampleMeeting(): SynthesisMeetingInput {
  return {
    id: '44444444-4444-4444-8444-444444444444',
    userId: '33333333-3333-4333-8333-333333333333',
    title: 'Daily 11:00 AM Engineering Sync',
    description: 'Platform & API roadmap check-in',
    attendeesJson: [
      { email: 'kunal@company.com', name: 'Kunal' },
      { email: 'priya@company.com', name: 'Priya' },
      { email: 'alex@company.com', name: 'Alex' },
    ],
    scheduledStart: new Date('2026-11-26T11:00:00.000Z'),
    scheduledEnd: new Date('2026-11-26T12:00:00.000Z'),
    morningNote: 'Out at dentist 11-12.',
  };
}

function create60MinuteSyntheticSegments(count = 200): SynthesisTranscriptSegment[] {
  const speakers = ['Priya', 'Alex', 'Elena', 'Marcus'];
  const segments: SynthesisTranscriptSegment[] = [];
  const intervalMs = Math.floor((60 * 60 * 1000) / count);

  for (let i = 0; i < count; i++) {
    const speakerName = speakers[i % speakers.length]!;
    const startedAtMs = i * intervalMs;
    let text = `Discussing sprint item ${i + 1}: telemetry latency and queue backpressure look healthy.`;
    if (i === 12) {
      text = 'Kunal, what is the status of the OAuth token encryption rollout?';
    } else if (i === 85) {
      text = 'Decision: we will standardize on pgvector HNSW with 1024-dim embeddings.';
    } else if (i === 142) {
      text = 'Kunal, can you commit to shipping multi-region failover by Friday?';
    } else if (i === 175) {
      text = 'Priya will publish the QA load-test report by Thursday afternoon.';
    }

    segments.push({
      id: randomUUID(),
      speakerName,
      speakerEmail: `${speakerName.toLowerCase()}@company.com`,
      text,
      source: 'audio',
      startedAtMs,
      endedAtMs: startedAtMs + 6000,
      isFinal: true,
    });
  }
  return segments;
}

describe('PostCallSynthesizer', () => {
  it('synthesizes a 60-minute synthetic transcript (~200 segments) via hierarchical map-reduce with GLM-5.3', async () => {
    const meeting = createSampleMeeting();
    const segments = create60MinuteSyntheticSegments(200);
    const deferredTurnId = '77777777-7777-4777-8777-777777777777';

    const agentTurns: SynthesisAgentTurn[] = [
      {
        id: '66666666-6666-4666-8666-666666666666',
        triggerSegmentId: segments[12]!.id,
        tier: 'tier1_grounded_fact',
        channel: 'voice',
        spokenText: 'OAuth encryption landed on staging yesterday; integration tests are running today.',
        citedChunkIds: ['88888888-8888-4888-8888-888888888888'],
        status: 'spoken',
        userCorrection: null,
        createdAt: new Date('2026-11-26T11:05:00.000Z'),
      },
      {
        id: deferredTurnId,
        triggerSegmentId: segments[142]!.id,
        tier: 'tier2_commitment_or_approval',
        channel: 'voice',
        spokenText: "I'll flag that for Kunal to confirm directly after the call.",
        citedChunkIds: [],
        status: 'deferred',
        userCorrection: null,
        createdAt: new Date('2026-11-26T11:42:00.000Z'),
      },
    ];

    const requests: ChatCompletionRequest[] = [];
    const completeChat = vi.fn(async (req: ChatCompletionRequest) => {
      requests.push(req);
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('extracting structured meeting notes from chunk')) {
        return {
          model: req.model ?? DEFAULT_SYNTHESIS_MODEL,
          content: JSON.stringify({
            summary: 'Chunk reviewed OAuth rollout, pgvector decision, and failover timeline.',
            topics: [
              {
                title: 'OAuth & pgvector Sync',
                timestampMs: segments[12]!.startedAtMs,
                summary: 'Reviewed OAuth staging status and HNSW vector indexing.',
              },
            ],
            decisions: [
              {
                summary: 'Standardize on pgvector HNSW with 1024-dim embeddings.',
                owner: 'Alex',
                timestampMs: segments[85]!.startedAtMs,
              },
            ],
            actionItems: [
              {
                ownerBucket: 'team',
                ownerName: 'Priya',
                title: 'Publish QA load-test report',
                dueHint: 'Thursday',
              },
            ],
            deferredQuestions: [],
          }),
        };
      }

      return {
        model: req.model ?? DEFAULT_SYNTHESIS_MODEL,
        content: JSON.stringify({
          tldr: 'Team aligned on pgvector HNSW indexing, confirmed OAuth staging rollout, and deferred Friday failover commitment to Kunal.',
          topics: [
            {
              title: 'OAuth Token Encryption Rollout',
              timestampMs: segments[12]!.startedAtMs,
              summary: 'Delegate reported OAuth encryption is on staging with integration tests running.',
            },
            {
              title: 'Vector Search Architecture',
              timestampMs: segments[85]!.startedAtMs,
              summary: 'Agreed to standardize on pgvector HNSW 1024-dim embeddings.',
            },
          ],
          decisions: [
            {
              summary: 'Standardize on pgvector HNSW with 1024-dim embeddings.',
              owner: 'Alex',
              timestampMs: segments[85]!.startedAtMs,
            },
          ],
          actionItems: [
            {
              ownerBucket: 'kunal',
              ownerName: 'Kunal',
              title: 'Confirm multi-region failover Friday timeline',
              dueHint: 'Today',
              sourceQuote: 'Kunal, can you commit to shipping multi-region failover by Friday?',
            },
            {
              ownerBucket: 'team',
              ownerName: 'Priya',
              title: 'Publish QA load-test report',
              dueHint: 'Thursday afternoon',
            },
          ],
          agentReplyAuditSummary:
            'Answered 1 grounded OAuth question accurately and safely deferred 1 Friday commitment request.',
          deferredQuestions: [
            {
              question: 'Can Kunal commit to shipping multi-region failover by Friday?',
              askedBy: 'Elena',
              timestampMs: segments[142]!.startedAtMs,
              turnId: deferredTurnId,
            },
          ],
        }),
      };
    });

    const synthesizer = new PostCallSynthesizer({
      chatClient: { completeChat },
      maxTranscriptChars: 8000,
      chunkMaxChars: 4500,
    });

    const output = await synthesizer.synthesize({
      meeting,
      segments,
      agentTurns,
      ownerName: 'Kunal',
    });

    expect(SynthesizedMeetingOutputSchema.safeParse(output).success).toBe(true);
    expect(requests.length).toBeGreaterThan(2); // Multiple map chunks + 1 reduce pass
    expect(requests.every((r) => r.model === DEFAULT_SYNTHESIS_MODEL)).toBe(true);
    expect(requests.every((r) => r.reasoningEffort === 'none')).toBe(true);
    expect(requests.every((r) => r.timeoutMs === DEFAULT_SYNTHESIS_TIMEOUT_MS)).toBe(true);
    expect(requests.at(-1)?.maxTokens).toBeGreaterThanOrEqual(8192);

    expect(output.topics).toHaveLength(2);
    expect(output.decisions).toHaveLength(1);
    expect(output.actionItems.filter((a) => a.ownerBucket === 'kunal')).toHaveLength(1);
    expect(output.actionItems.filter((a) => a.ownerBucket === 'team')).toHaveLength(1);
    expect(output.deferredQuestions).toHaveLength(1);
    expect(output.deferredQuestions[0]?.turnId).toBe(deferredTurnId);
  });

  it('handles markdown-fenced JSON with trailing commas and retries once on invalid JSON', async () => {
    const meeting = createSampleMeeting();
    const segments: SynthesisTranscriptSegment[] = [
      {
        id: randomUUID(),
        speakerName: 'Priya',
        speakerEmail: 'priya@company.com',
        text: 'Kunal, did the calendar sync deploy?',
        source: 'audio',
        startedAtMs: 15_000,
        endedAtMs: 18_000,
        isFinal: true,
      },
    ];

    let attempt = 0;
    const completeChat = vi.fn(async () => {
      attempt++;
      if (attempt === 1) {
        return {
          model: DEFAULT_SYNTHESIS_MODEL,
          content: 'Sure, here is the JSON: { invalid json without quotes',
        };
      }
      return {
        model: DEFAULT_SYNTHESIS_MODEL,
        content: [
          '```json',
          '{',
          '  "tldr": "Quick check on calendar sync deployment.",',
          '  "topics": [{ "title": "Calendar Sync", "timestampMs": 15000, "summary": "Confirmed deployment status.", }],',
          '  "decisions": [],',
          '  "actionItems": [{ "ownerBucket": "kunal", "ownerName": "Kunal", "title": "Review sync metrics" }],',
          '  "agentReplyAuditSummary": "Stayed silent as no grounded update was triggered.",',
          '  "deferredQuestions": []',
          '}',
          '```',
        ].join('\n'),
      };
    });

    const synthesizer = new PostCallSynthesizer({
      chatClient: { completeChat },
    });

    const output = await synthesizer.synthesize({
      meeting,
      segments,
      agentTurns: [],
    });

    expect(attempt).toBe(2);
    expect(output.tldr).toBe('Quick check on calendar sync deployment.');
    expect(output.topics[0]?.timestampMs).toBe(15_000);
    expect(output.actionItems[0]?.ownerBucket).toBe('kunal');
  });

  it('recovers when attempt 0 returns empty content due to reasoning/length exhaustion by escalating maxTokens and omitting empty assistant echo', async () => {
    const meeting = createSampleMeeting();
    const segments: SynthesisTranscriptSegment[] = [
      {
        id: randomUUID(),
        speakerName: 'Priya',
        speakerEmail: 'priya@company.com',
        text: 'We aligned on shipping the telemetry dashboard Friday.',
        source: 'audio',
        startedAtMs: 5_000,
        endedAtMs: 9_000,
        isFinal: true,
      },
    ];

    const capturedRequests: ChatCompletionRequest[] = [];
    const completeChat = vi.fn(async (req: ChatCompletionRequest) => {
      capturedRequests.push(req);
      if (capturedRequests.length === 1) {
        return {
          model: DEFAULT_SYNTHESIS_MODEL,
          content: '',
          reasoningContent: 'Let me think carefully about the transcript...'.repeat(20),
          finishReason: 'length',
          usage: { prompt_tokens: 500, completion_tokens: 4096, total_tokens: 4596 },
        };
      }
      return {
        model: DEFAULT_SYNTHESIS_MODEL,
        content:
          '<think>concise check</think>\n' +
          JSON.stringify({
            tldr: 'Team aligned on shipping telemetry dashboard Friday.',
            topics: [{ title: 'Telemetry', timestampMs: 5000, summary: 'Friday launch target.' }],
            decisions: [],
            action_items: [{ owner_bucket: 'team', owner_name: 'Priya', title: 'Ship dashboard', due_hint: 'Friday' }],
            agent_reply_audit_summary: 'Agent stayed silent.',
            deferred_questions: [],
          }),
        finishReason: 'stop',
      };
    });

    const synthesizer = new PostCallSynthesizer({
      chatClient: { completeChat },
      maxTokens: 4096,
    });

    const output = await synthesizer.synthesize({
      meeting,
      segments,
      agentTurns: [],
    });

    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[0]?.reasoningEffort).toBe('none');
    expect(capturedRequests[0]?.responseFormat).toEqual({ type: 'json_object' });
    // Retry escalated maxTokens, dropped strict responseFormat, and did NOT echo empty assistant turn
    expect(capturedRequests[1]?.maxTokens).toBeGreaterThan(4096);
    expect(capturedRequests[1]?.responseFormat).toBeUndefined();
    expect(capturedRequests[1]?.messages.some((m) => m.role === 'assistant' && m.content === '')).toBe(false);

    expect(output.tldr).toBe('Team aligned on shipping telemetry dashboard Friday.');
    expect(output.actionItems[0]).toMatchObject({
      ownerBucket: 'team',
      ownerName: 'Priya',
      title: 'Ship dashboard',
      dueHint: 'Friday',
    });
  });

  it('repairs truncated JSON, unclosed markdown fences, dangling first keys, and ignores leading/trailing prose braces', async () => {
    const truncated =
      '```json\n{"tldr":"Wrapped up sprint review.","topics":[{"title":"Sprint","summary":"Completed all P0s."}],"decisions":[],"actionItems":[{"ownerBucket":"kunal","ownerName":"Kunal","title":"Approve PR"}]';
    expect(repairTruncatedJson(extractJsonString(truncated))).not.toBeNull();
    const parsed = parseJsonObjectFromLlm(truncated);
    expect((parsed as { tldr: string }).tldr).toBe('Wrapped up sprint review.');

    // Truncated right inside the first key of a nested object + truncated decimal number
    const truncatedFirstKey = '{"tldr":"Summary","topics":[{"tit';
    expect(parseJsonObjectFromLlm(truncatedFirstKey)).toEqual({ tldr: 'Summary', topics: [{}] });
    const truncatedDecimal = '{"tldr":"Summary","topics":[{"title":"A","timestampMs":12.';
    expect(parseJsonObjectFromLlm(truncatedDecimal)).toEqual({
      tldr: 'Summary',
      topics: [{ title: 'A' }],
    });

    // Ignores both leading AND trailing prose with braces around the JSON object
    const withSurroundingProse =
      'Note {placeholder} before output:\n{"tldr":"Short sync.","topics":[]}\nNote: template placeholder {foo} ignored.';
    const parsed2 = parseJsonObjectFromLlm(withSurroundingProse) as { tldr: string };
    expect(parsed2.tldr).toBe('Short sync.');

    const meeting = createSampleMeeting();
    const synthesizer = new PostCallSynthesizer({
      chatClient: {
        completeChat: vi.fn(async () => ({
          model: DEFAULT_SYNTHESIS_MODEL,
          content: truncated,
          finishReason: 'length',
        })),
      },
    });

    const output = await synthesizer.synthesize({
      meeting,
      segments: [
        {
          id: randomUUID(),
          speakerName: 'Alex',
          speakerEmail: 'alex@company.com',
          text: 'Completed all P0s, Kunal please approve PR.',
          source: 'audio',
          startedAtMs: 1000,
          endedAtMs: 4000,
          isFinal: true,
        },
      ],
      agentTurns: [],
    });

    expect(output.tldr).toBe('Wrapped up sprint review.');
    expect(output.actionItems).toHaveLength(1);
    expect(output.actionItems[0]?.title).toBe('Approve PR');
  });

  it('returns deterministic fallback summary when all retries return empty/unparseable output, or throws when disabled', async () => {
    const meeting = createSampleMeeting();
    const segments: SynthesisTranscriptSegment[] = [
      {
        id: randomUUID(),
        speakerName: 'Priya',
        speakerEmail: 'priya@company.com',
        text: 'Can Kunal confirm the cutover date?',
        source: 'audio',
        startedAtMs: 12_000,
        endedAtMs: 15_000,
        isFinal: true,
      },
    ];
    const deferredTurn: SynthesisAgentTurn = {
      id: '77777777-7777-4777-8777-777777777777',
      triggerSegmentId: segments[0]!.id,
      tier: 'tier2_commitment_or_approval',
      channel: 'voice',
      spokenText: "I'll flag that for Kunal to confirm.",
      citedChunkIds: [],
      status: 'deferred',
      userCorrection: null,
      createdAt: new Date(),
    };

    const alwaysEmpty = vi.fn(async () => ({
      model: DEFAULT_SYNTHESIS_MODEL,
      content: '',
      finishReason: 'length',
    }));

    const resilientSynthesizer = new PostCallSynthesizer({
      chatClient: { completeChat: alwaysEmpty },
      maxRepairRetries: 1,
    });
    const fallback = await resilientSynthesizer.synthesize({
      meeting,
      segments,
      agentTurns: [deferredTurn],
    });
    expect(SynthesizedMeetingOutputSchema.safeParse(fallback).success).toBe(true);
    expect(fallback.tldr).toContain(meeting.title);
    expect(fallback.deferredQuestions).toHaveLength(1);
    expect(fallback.deferredQuestions[0]?.question).toContain('cutover date');

    const strictSynthesizer = new PostCallSynthesizer({
      chatClient: { completeChat: alwaysEmpty },
      maxRepairRetries: 1,
      fallbackOnValidationFailure: false,
    });
    await expect(
      strictSynthesizer.synthesize({
        meeting,
        segments,
        agentTurns: [deferredTurn],
      }),
    ).rejects.toThrow(/Post-call synthesis failed JSON schema validation/);
  });
});
