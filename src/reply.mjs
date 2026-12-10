import fs from 'node:fs';
import path from 'node:path';
import { draftOwnerReply } from './llm.mjs';
import {
  DEFAULT_LISTING_URL,
  closeProfileContext,
  launchProfileContext,
} from './session.mjs';

export const DEFAULT_BUSINESS_NAME = 'Home Cartel';

export const REVIEWS_TAB_SELECTORS = [
  'button[role="tab"][aria-label*="Reviews" i]',
  'button[role="tab"]:has-text("Reviews")',
  '[role="tab"]:has-text("Reviews")',
];

async function clickReviewsTabIfPresent(page, onProgress) {
  for (const selector of REVIEWS_TAB_SELECTORS) {
    const tab = page.locator(selector).first();
    try {
      if ((await tab.count()) > 0 && (await tab.isVisible())) {
        const selected = await tab.getAttribute('aria-selected');
        if (selected !== 'true') {
          onProgress?.('Opening Reviews tab');
          await tab.click({ timeout: 5000 });
          await page.waitForTimeout(1200);
        }
        return true;
      }
    } catch {
      // Try next selector.
    }
  }
  return false;
}

/**
 * Extract visible customer reviews from a loaded Google Maps listing page.
 * Anchored on Google Maps' data-review-id cards and accessible star aria-labels.
 */
export async function extractReviewsFromPage(page, { limit = 5, onProgress } = {}) {
  await clickReviewsTabIfPresent(page, onProgress);

  // Give Maps a brief moment to populate review cards after opening the tab.
  await page
    .locator('[data-review-id]')
    .first()
    .waitFor({ state: 'visible', timeout: 6000 })
    .catch(() => {});

  // Expand truncated review bodies ("More") so the owner reply has full context.
  const moreButtons = page.locator(
    '[data-review-id] button[aria-label="See more"], [data-review-id] button:has-text("More")'
  );
  const moreCount = Math.min(await moreButtons.count().catch(() => 0), limit * 2);
  for (let i = 0; i < moreCount; i += 1) {
    try {
      const btn = moreButtons.nth(i);
      if (await btn.isVisible()) await btn.click({ timeout: 1000 });
    } catch {
      // Best-effort expansion.
    }
  }

  const extracted = await page.evaluate((maxItems) => {
    const rawCards = Array.from(document.querySelectorAll('[data-review-id]'));
    // Maps sometimes nests inner elements that carry the same data-review-id; keep outer cards.
    const seenIds = new Set();
    const cards = [];
    for (const el of rawCards) {
      const id = el.getAttribute('data-review-id') || '';
      if (id && seenIds.has(id)) continue;
      if (id) seenIds.add(id);
      cards.push(el);
    }

    const parseRating = (card) => {
      const starEl =
        card.querySelector('[role="img"][aria-label*="star" i]') ||
        card.querySelector('[aria-label*="star" i]');
      const label = starEl?.getAttribute('aria-label') || '';
      const match = label.match(/(\d(?:\.\d+)?)/);
      return match ? Number(match[1]) : null;
    };

    const pickFirstText = (card, selectors) => {
      for (const sel of selectors) {
        const el = card.querySelector(sel);
        const value = el?.textContent?.trim();
        if (value) return value;
      }
      return '';
    };

    const results = [];
    for (const card of cards) {
      if (results.length >= maxItems) break;
      const reviewId = card.getAttribute('data-review-id') || '';
      const reviewer = pickFirstText(card, [
        '[data-reviewer-name]',
        '.d4r55',
        'button[aria-label^="Photo of"] ~ div button',
        'a[href*="/maps/contrib/"] div',
      ]);
      const rating = parseRating(card);
      const relativeDate = pickFirstText(card, [
        '[data-review-date]',
        '.rsqaWe',
        '.xRkPPb',
      ]);
      const text = pickFirstText(card, [
        '[data-review-text]',
        '.wiI7pd',
        '.MyEned span',
      ]);
      const ownerReply = pickFirstText(card, [
        '[data-owner-reply]',
        '.CDe7pd .wiI7pd',
      ]);

      if (!reviewer && rating === null && !text) continue;
      results.push({
        reviewId,
        reviewer: reviewer || 'Anonymous',
        rating,
        relativeDate,
        text,
        ownerReply,
        hasOwnerReply: Boolean(ownerReply),
      });
    }
    return results;
  }, limit);

  return extracted;
}

export async function fetchListingReviews(
  account,
  {
    url = DEFAULT_LISTING_URL,
    channel,
    headless = true,
    limit = 5,
    onProgress,
  } = {}
) {
  const { context, page } = await launchProfileContext(account, { headless, channel });
  try {
    onProgress?.(`Opening listing: ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});

    const title = await page.title().catch(() => '');
    const inferredBusiness =
      title.replace(/\s*-\s*Google Maps\s*$/i, '').trim() || DEFAULT_BUSINESS_NAME;

    const reviews = await extractReviewsFromPage(page, { limit, onProgress });
    return {
      listingUrl: page.url(),
      businessName: inferredBusiness,
      reviews,
    };
  } finally {
    await closeProfileContext(context);
  }
}

export async function draftRepliesForReviews(reviews, options = {}) {
  const {
    businessName = DEFAULT_BUSINESS_NAME,
    businessContext,
    unansweredOnly = false,
    tone = 'warm and professional',
    instructions = '',
    baseUrl,
    apiKey,
    model,
    envPath,
    maxTokens,
    temperature,
    onProgress,
  } = options;

  const targetReviews = unansweredOnly
    ? reviews.filter((r) => !r.hasOwnerReply)
    : reviews;

  const results = [];
  for (let i = 0; i < targetReviews.length; i += 1) {
    const review = targetReviews[i];
    onProgress?.(
      `Drafting owner reply ${i + 1}/${targetReviews.length} for ${review.reviewer || 'customer'}...`
    );
    const drafted = await draftOwnerReply({
      businessName,
      businessContext,
      reviewerName: review.reviewer,
      rating: review.rating,
      reviewText: review.text,
      tone,
      instructions,
      baseUrl,
      apiKey,
      model,
      envPath,
      maxTokens,
      temperature,
    });
    results.push({
      review,
      draft: drafted.draft,
      model: drafted.model,
      usage: drafted.usage,
    });
  }
  return results;
}

export function formatDraftsMarkdown(results, { businessName = DEFAULT_BUSINESS_NAME, listingUrl = '' } = {}) {
  const lines = [`# Owner Reply Drafts — ${businessName}`, ''];
  if (listingUrl) {
    lines.push(`Listing: ${listingUrl}`, '');
  }
  lines.push(
    '> Review and approve each draft before posting it from your Google Business Profile.',
    ''
  );

  results.forEach((item, index) => {
    const { review, draft, model } = item;
    const stars = review.rating !== null && review.rating !== undefined ? `${review.rating}/5` : 'unrated';
    const meta = [review.reviewer || 'Customer', stars, review.relativeDate].filter(Boolean).join(' · ');
    lines.push(`## ${index + 1}. ${meta}`);
    lines.push('');
    lines.push('**Customer review:**');
    lines.push(`> ${review.text || '(rating only, no comment)'}`);
    lines.push('');
    if (review.ownerReply) {
      lines.push('**Existing owner reply:**');
      lines.push(`> ${review.ownerReply}`);
      lines.push('');
    }
    lines.push(`**Draft owner reply** (\`${model}\`):`);
    lines.push('');
    lines.push(draft);
    lines.push('');
  });

  return lines.join('\n');
}

export function writeDraftsFile(outPath, results, meta) {
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const content = resolved.endsWith('.json')
    ? JSON.stringify({ ...meta, generatedAt: new Date().toISOString(), drafts: results }, null, 2)
    : formatDraftsMarkdown(results, meta);
  fs.writeFileSync(resolved, content, 'utf8');
  return resolved;
}
