#!/usr/bin/env node
// Job-scoped MCP server, started by Nodus for ONE agent-node run (see
// runEngine.runAgentNode). It gives the agent exactly three tools:
//   get_job          — the task, inputs (reference images inline), outputs, limits
//   submit_revision  — save an attempt (preview render, model file…); counted
//   finish           — name the final outputs
// The limits are enforced by the Nodus server, not here: it refuses revisions
// past the limit or after the deadline.
//
// Env: NODUS_URL, NODUS_JOB_ID, NODUS_JOB_TOKEN (set by Nodus).

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs';
import sharp from 'sharp';

const BASE = process.env.NODUS_URL || 'http://127.0.0.1:3002';
const JOB = process.env.NODUS_JOB_ID;
const TOKEN = process.env.NODUS_JOB_TOKEN;

async function call(method, path, body) {
  const res = await fetch(`${BASE}/api/jobs/${JOB}${path}`, {
    method,
    headers: { 'X-Job-Token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await res.json();
  if (!j.ok) throw new Error(`${j.error.code}: ${j.error.message}`);
  return j.data;
}

const text = (t) => ({ type: 'text', text: t });
const server = new McpServer({ name: 'nodus_job', version: '1.0.0' });
const wrap = (fn) => async (args) => {
  try {
    return { content: await fn(args) };
  } catch (e) {
    return { isError: true, content: [text(e.message)] };
  }
};

server.registerTool(
  'get_job',
  { description: 'Your task, inputs (reference images are shown inline), the outputs to produce, your work folder and your remaining revisions/time. Call this first.', inputSchema: {} },
  wrap(async () => {
    const j = await call('GET', '');
    const content = [
      text(
        [
          `TASK:\n${j.task}`,
          `WORK FOLDER (save files here): ${j.workDir}`,
          `INPUTS:\n${j.inputs.map((i) => `- ${i.name} (${i.type}): ${i.path ?? JSON.stringify(i.text)}`).join('\n') || '- none'}`,
          `OUTPUTS to provide in finish:\n${j.outputs.map((o) => `- ${o.name} (${o.type})`).join('\n')}`,
          `LIMITS: ${j.revisionsLeft} of ${j.limits.maxRevisions} revisions left, ${j.secondsLeft}s left.`,
          j.revisions.length ? `REVISIONS SO FAR:\n${j.revisions.map((r) => `- #${r.n} score ${r.score ?? '—'}: ${r.note}`).join('\n')}` : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      ),
    ];
    for (const i of j.inputs) {
      if (i.type !== 'image' || !i.path || !fs.existsSync(i.path)) continue;
      try {
        const buf = await sharp(i.path).resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
        content.push(text(`Input "${i.name}":`), { type: 'image', data: buf.toString('base64'), mimeType: 'image/png' });
      } catch {
        /* not an image sharp can read */
      }
    }
    return content;
  }),
);

server.registerTool(
  'submit_revision',
  {
    description: 'Save one attempt: absolute paths of the files you made (a preview render first, plus the model/file if the output is a file), a one-line note on what changed, and a 0–10 score for how well it matches the task. Counted against your revision limit.',
    inputSchema: {
      files: z.array(z.string()).min(1).describe('absolute file paths'),
      note: z.string().describe('what changed in this attempt'),
      score: z.number().min(0).max(10).optional().describe('your honest 0–10 match to the task'),
    },
  },
  wrap(async (args) => [text((await call('POST', '/revisions', args)).message)]),
);

server.registerTool(
  'finish',
  {
    description: 'Finish the job: give a value for each output (absolute file path for image/mesh outputs, text otherwise). Outputs you leave out fall back to your best revision. Stop after calling this.',
    inputSchema: {
      outputs: z.record(z.string()).describe('output name → absolute file path or text'),
      note: z.string().optional(),
    },
  },
  wrap(async (args) => [text((await call('POST', '/finish', args)).message)]),
);

await server.connect(new StdioServerTransport());
