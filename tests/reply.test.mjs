import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { chromium } from 'playwright';
import {
  buildOwnerReplyMessages,
  buildReviewCommentMessages,
  chatCompletion,
  draftOwnerReply,
  draftReviewComment,
  listModels,
  parseEnvContent,
  resolveLlmConfig,
} from '../src/llm.mjs';
import {
  draftRepliesForReviews,
  extractReviewsFromPage,
  formatDraftsMarkdown,
  writeDraftsFile,
} from '../src/reply.mjs';

const CHANNEL = process.env.PW_CHANNEL || 'chrome';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'google-reply-'));
}

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('parseEnvContent handles quotes, comments, and blank lines', () => {
  const parsed = parseEnvContent(`
    # comment
    LLM_BASE_URL=https://api.abliteration.ai/v1
    LLM_API_KEY="ak_test_123"
    LLM_MODEL='abliterated-model-large-flash'
  `);
  assert.deepEqual(parsed, {
    LLM_BASE_URL: 'https://api.abliteration.ai/v1',
    LLM_API_KEY: 'ak_test_123',
    LLM_MODEL: 'abliterated-model-large-flash',
  });
});

test('resolveLlmConfig reads from .env file and respects explicit overrides', () => {
  const dir = makeTempDir();
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(
    envPath,
    'LLM_BASE_URL=https://example.test/v1/\nLLM_API_KEY=ak_from_file\nLLM_MODEL=model-a\n'
  );
  const prevUrl = process.env.LLM_BASE_URL;
  const prevKey = process.env.LLM_API_KEY;
  const prevModel = process.env.LLM_MODEL;
  delete process.env.LLM_BASE_URL;
  delete process.env.LLM_API_KEY;
  delete process.env.LLM_MODEL;
  try {
    const cfg = resolveLlmConfig({ envPath });
    assert.equal(cfg.baseUrl, 'https://example.test/v1');
    assert.equal(cfg.apiKey, 'ak_from_file');
    assert.equal(cfg.model, 'model-a');

    const overridden = resolveLlmConfig({ envPath, model: 'model-b', apiKey: 'ak_override' });
    assert.equal(overridden.model, 'model-b');
    assert.equal(overridden.apiKey, 'ak_override');
  } finally {
    if (prevUrl === undefined) delete process.env.LLM_BASE_URL;
    else process.env.LLM_BASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.LLM_API_KEY;
    else process.env.LLM_API_KEY = prevKey;
    if (prevModel === undefined) delete process.env.LLM_MODEL;
    else process.env.LLM_MODEL = prevModel;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listModels, chatCompletion, and draftOwnerReply call OpenAI-compatible endpoints cleanly', async () => {
  let lastRequest = null;
  const server = await startServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    lastRequest = {
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      body: bodyText ? JSON.parse(bodyText) : null,
    };

    if (req.headers.authorization !== 'Bearer ak_valid_key') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'API key is invalid, expired, or revoked.' } }));
      return;
    }

    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'abliterated-model-large-flash', name: 'Abliterated Large Flash' }],
        })
      );
      return;
    }

    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          model: lastRequest.body.model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: '  Thank you so much, Maria! We are glad the lamps arrived quickly.  ',
              },
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 18, total_tokens: 58 },
        })
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  try {
    const baseUrl = `${server.baseUrl}/v1`;
    const models = await listModels({ baseUrl, apiKey: 'ak_valid_key' });
    assert.equal(models.length, 1);
    assert.equal(models[0].id, 'abliterated-model-large-flash');

    const drafted = await draftOwnerReply({
      baseUrl,
      apiKey: 'ak_valid_key',
      model: 'abliterated-model-large-flash',
      businessName: 'Home Cartel',
      reviewerName: 'Maria',
      rating: 5,
      reviewText: 'Great lamps and super fast delivery!',
    });
    assert.equal(drafted.draft, 'Thank you so much, Maria! We are glad the lamps arrived quickly.');
    assert.equal(lastRequest.url, '/v1/chat/completions');
    assert.equal(lastRequest.auth, 'Bearer ak_valid_key');
    assert.match(lastRequest.body.messages[1].content, /Home Cartel/);
    assert.match(lastRequest.body.messages[1].content, /5 \/ 5 stars/);

    await assert.rejects(
      () =>
        chatCompletion(buildOwnerReplyMessages({ reviewText: 'test' }), {
          baseUrl,
          apiKey: 'sk-ws-bad',
        }),
      /401.*invalid, expired, or revoked/i
    );
  } finally {
    await server.close();
  }
});

test('extractReviewsFromPage clicks Reviews tab, expands More, and drafts replies only for unanswered reviews', async () => {
  const html = `<!doctype html>
  <html><head><title>Home Cartel - Google Maps</title></head>
  <body>
    <button role="tab" aria-label="Overview" aria-selected="true">Overview</button>
    <button role="tab" aria-label="Reviews for Home Cartel" aria-selected="false">Reviews</button>
    <div id="reviews-panel" hidden>
      <div data-review-id="rev-1">
        <div class="d4r55">Ana Cruz</div>
        <span role="img" aria-label="5 stars"></span>
        <span class="rsqaWe">2 weeks ago</span>
        <span class="wiI7pd">Short preview...</span>
        <button aria-label="See more" onclick="this.previousElementSibling.textContent='Beautiful pendant lights and helpful staff at the showroom.'">More</button>
      </div>
      <div data-review-id="rev-2">
        <div class="d4r55">Mark Lee</div>
        <span role="img" aria-label="2 stars"></span>
        <span class="rsqaWe">1 month ago</span>
        <span class="wiI7pd">Delivery took longer than expected.</span>
        <div class="CDe7pd"><span class="wiI7pd">Thanks for the feedback, Mark.</span></div>
      </div>
    </div>
    <script>
      document.querySelector('button[aria-label*="Reviews"]').addEventListener('click', (e) => {
        e.currentTarget.setAttribute('aria-selected', 'true');
        document.getElementById('reviews-panel').hidden = false;
      });
    </script>
  </body></html>`;

  const fixtureServer = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  const llmServer = await startServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-1',
        model: body.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: 'Thank you, Ana! We are thrilled you loved our pendant lights and showroom team.',
            },
          },
        ],
      })
    );
  });

  const browser = await chromium.launch({ headless: true, channel: CHANNEL });
  const dir = makeTempDir();
  try {
    const page = await browser.newPage();
    await page.goto(fixtureServer.baseUrl, { waitUntil: 'domcontentloaded' });
    const reviews = await extractReviewsFromPage(page, { limit: 5 });

    assert.equal(reviews.length, 2);
    assert.equal(reviews[0].reviewer, 'Ana Cruz');
    assert.equal(reviews[0].rating, 5);
    assert.equal(reviews[0].text, 'Beautiful pendant lights and helpful staff at the showroom.');
    assert.equal(reviews[0].hasOwnerReply, false);

    assert.equal(reviews[1].reviewer, 'Mark Lee');
    assert.equal(reviews[1].rating, 2);
    assert.equal(reviews[1].hasOwnerReply, true);

    const drafted = await draftRepliesForReviews(reviews, {
      businessName: 'Home Cartel',
      unansweredOnly: true,
      baseUrl: `${llmServer.baseUrl}/v1`,
      apiKey: 'ak_test',
      model: 'abliterated-model-large-flash',
    });
    assert.equal(drafted.length, 1);
    assert.equal(drafted[0].review.reviewer, 'Ana Cruz');
    assert.match(drafted[0].draft, /Ana/);

    const md = formatDraftsMarkdown(drafted, {
      businessName: 'Home Cartel',
      listingUrl: fixtureServer.baseUrl,
    });
    assert.match(md, /Owner Reply Drafts — Home Cartel/);
    assert.match(md, /Ana Cruz/);

    const savedPath = writeDraftsFile(path.join(dir, 'drafts.md'), drafted, {
      businessName: 'Home Cartel',
      listingUrl: fixtureServer.baseUrl,
    });
    assert.equal(fs.existsSync(savedPath), true);
  } finally {
    await browser.close();
    await fixtureServer.close();
    await llmServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildReviewCommentMessages includes lighting context for Home Cartel and honors custom overrides', async () => {
  const defaultMessages = buildReviewCommentMessages({ rating: 5 });
  assert.match(defaultMessages[1].content, /Home Cartel/);
  assert.match(defaultMessages[1].content, /lighting|lamps|chandeliers/i);

  const otherBizMessages = buildReviewCommentMessages({
    businessName: 'Blue Bottle Coffee',
    rating: 5,
  });
  assert.doesNotMatch(otherBizMessages[1].content, /chandeliers/i);

  const customMessages = buildReviewCommentMessages({
    businessName: 'Blue Bottle Coffee',
    businessContext: 'specialty coffee roastery and cafe',
    rating: 4,
  });
  assert.match(customMessages[1].content, /specialty coffee roastery and cafe/);

  const dir = makeTempDir();
  const envPath = path.join(dir, '.env');
  let seenBody = null;
  const server = await startServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seenBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-ctx',
        model: seenBody.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'Great pendant lights.' } }],
      })
    );
  });

  try {
    fs.writeFileSync(
      envPath,
      `LLM_BASE_URL=${server.baseUrl}/v1\nLLM_API_KEY=ak_test\nLLM_MODEL=qwen-plus\nLLM_BUSINESS_CONTEXT=designer lighting and ceiling fans\n`
    );
    const prevCtx = process.env.LLM_BUSINESS_CONTEXT;
    delete process.env.LLM_BUSINESS_CONTEXT;
    try {
      const drafted = await draftReviewComment({
        envPath,
        baseUrl: `${server.baseUrl}/v1`,
        apiKey: 'ak_test',
        model: 'qwen-plus',
        businessName: 'Custom Showroom',
        rating: 5,
      });
      assert.equal(drafted.comment, 'Great pendant lights.');
      assert.match(seenBody.messages[1].content, /designer lighting and ceiling fans/);
    } finally {
      if (prevCtx === undefined) delete process.env.LLM_BUSINESS_CONTEXT;
      else process.env.LLM_BUSINESS_CONTEXT = prevCtx;
    }
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
