const fetch = require("node-fetch");
const { EVENT_NAME, EVENT_BLURB, SCANNER_ROLE } = require("./eventConfig");

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const MODEL = "claude-sonnet-5-5"; // vision + web_search together, same key as emblemic-backend (Sonnet 4.5 was retired)
// Sonnet 5.5 thinks adaptively by default; "between_tools" skips up-front thinking so the
// existing max_tokens budgets still go to the answer (same setting emblemic-backend uses).
const THINKING = { type: "between_tools" };

const SCAN_PROMPT_HEADER = `You're looking at a photo taken at ${EVENT_BLURB}. The photo shows a
booth, sign, logo, or business card for one exhibiting company. The person scanning is ${SCANNER_ROLE}.

1. Identify the company/brand shown, as best you can from the image.
2. Use the web_search tool to look up what's actually current about them right now — don't rely
   only on what you already know. Search for their flagship product, whether they're publicly
   traded (plenty of exhibitors at a show like this won't be — that's fine, say so plainly), where
   people typically find or reach them, and any notable recent news.
3. Write ONE short, plain sentence for each field below, grounded in what you actually found. If
   a search comes back empty or you can't identify the company with confidence, say so honestly
   in that field instead of guessing.`;

// When the scanner has saved a LinkedIn URL and/or company name, this becomes step 2b: an
// extra search pass on the SCANNER's side, so the score can reflect a real two-sided fit
// instead of just "is this company generically good." Public profiles/pages are sometimes
// not indexed or visible to a search — the instruction is explicit that finding nothing
// is a valid, honestly-reported outcome, not license to invent background.
const BUYER_CONTEXT_STEP = (linkedinUrl, companyName) => `
2b. Also use web_search to learn about the SCANNER doing this scan, so the score reflects how well
    this company fits THEM specifically, not just a generic read on the company being scanned:
    ${linkedinUrl ? `- Their LinkedIn profile: ${linkedinUrl} — note their public headline/experience if the search surfaces it.\n    ` : ""}${companyName ? `- Their company: ${companyName} — look up what this company actually does.\n    ` : ""}If a search comes back empty or the profile isn't publicly visible, say so plainly in
    score_reasons rather than inventing background.`;

// Set when Circuit's live scanner already matched the logo through Emblix's recognition
// (Google Vision + Emblemic's brand database). It saves Claude the identification step so the
// scan comes back faster, while still letting the photo overrule a wrong match.
const DETECTED_BRAND_STEP = (brand, confidence) => `
1a. Emblemic's logo recognition has already matched the logo in this photo to "${brand}"${
  Number.isFinite(confidence) ? ` (match confidence ${Math.round(confidence * 100)}%)` : ""}. Treat that
    as the company unless the photo clearly shows a different one, and put your searches toward
    what's current about them rather than toward identifying them.`;

function buildScoreInstructions(goalsList, hasBuyerContext) {
  const hasGoals = goalsList.length > 0;
  const bullets = [];
  if (hasGoals) {
    bullets.push(`the scanner's own stated goals for this show:\n   ${goalsList.map((g) => `- ${g}`).join("\n   ")}`);
  }
  if (hasBuyerContext) {
    bullets.push(`whether this company's actual business meaningfully complements what you found about the scanner's own background/company in step 2b — a specific two-sided read (customer fit, partnership fit, investor fit — whatever the goals point to), not just "this is a good company"`);
  }
  bullets.push(`general signal quality — a real, findable, active company with a clear product scores higher than one you couldn't pin down`);

  const openLine = hasGoals || hasBuyerContext
    ? `Compute an "Emblemic Score" from 0-100: how strong a match this company is worth prioritizing as a follow-up. Weigh:`
    : `Compute an "Emblemic Score" from 0-100 rating general follow-up worth. The scanner hasn't set goals or shared their own background yet, so score on:`;

  return `
4. ${openLine}
   ${bullets.map((b) => `- ${b}`).join("\n   ")}
   This is a first-pass score — don't overclaim precision; a plain, defensible estimate is right.
   Also write score_label as a short 2-4 word priority tag (e.g. "Strong match", "Worth a look",
   "Low priority", "Not enough signal") and score_reasons as ONE sentence grounded in what you
   actually found${hasBuyerContext ? ", naming the buyer-side fit specifically when it meaningfully affected the score" : ""}.`;
}

const SCAN_PROMPT_FOOTER = `
After you've searched, reply with ONLY a JSON object as your final message, no other text, in
exactly this shape:
{"company_name": string, "confidence": "high"|"medium"|"low"|"unknown",
 "product": string, "market": string, "find_them": string, "news": string, "why_follow_up": string,
 "score": number, "score_label": string, "score_reasons": string}

Field meanings — product: their flagship product or category. market: public trading status/
ticker if publicly traded, otherwise company stage or size if you found it, otherwise say it's
privately held with no further detail found. find_them: how a buyer would typically track this
company down, or where they're based/sell. news: the most notable current thing you found about
them, or say there's nothing notable turned up. why_follow_up: one compelling, honestly-grounded
sentence on why this could be worth a follow-up meeting.`;

// Shared low-level call — every function below hits the same endpoint/model with the
// same headers, just different bodies (tools, prompt, max_tokens).
async function callAnthropic(body) {
  const res = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Anthropic API ${res.status}: ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  const textBlocks = (data.content || []).filter((b) => b.type === "text");
  return textBlocks.map((b) => b.text).join("\n\n").trim();
}

async function identifyVendor(imageBuffer, mimeType, goals, buyerContext) {
  const goalsList = Array.isArray(goals) ? goals.filter(Boolean) : [];
  const linkedinUrl = (buyerContext && buyerContext.linkedinUrl) || "";
  const companyName = (buyerContext && buyerContext.companyName) || "";
  const hasBuyerContext = !!(linkedinUrl || companyName);

  const buyerContextStep = hasBuyerContext ? BUYER_CONTEXT_STEP(linkedinUrl, companyName) : "";
  const scoreInstructions = buildScoreInstructions(goalsList, hasBuyerContext);
  const detectedBrand = String((buyerContext && buyerContext.detectedBrand) || "").replace(/[\r\n"`]/g, " ").trim().slice(0, 120);
  const detectedConfidence = buyerContext && buyerContext.detectedConfidence;
  const detectedStep = detectedBrand ? DETECTED_BRAND_STEP(detectedBrand, detectedConfidence) : "";
  const scanPrompt = SCAN_PROMPT_HEADER + detectedStep + buyerContextStep + scoreInstructions + SCAN_PROMPT_FOOTER;

  const body = {
    model: MODEL,
    thinking: THINKING,
    max_tokens: 1300,
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: mimeType, data: imageBuffer.toString("base64") } },
          { type: "text", text: scanPrompt },
        ],
      },
    ],
  };

  const res = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Anthropic API ${res.status}: ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  // Final text block across all content (tool_use rounds included) — take the last text block,
  // since that's Claude's answer after any web_search rounds.
  const textBlocks = (data.content || []).filter((b) => b.type === "text");
  const lastText = textBlocks.length ? textBlocks[textBlocks.length - 1].text : "";
  const result = parseJsonLoose(lastText);

  // Defensive clamp — Claude usually follows the shape, but a scan feeding into a saved score
  // shouldn't trust an out-of-range or missing number blindly.
  let score = Number(result.score);
  if (!Number.isFinite(score)) score = null;
  else score = Math.max(0, Math.min(100, Math.round(score)));
  result.score = score;
  result.score_label = typeof result.score_label === "string" ? result.score_label : "";
  result.score_reasons = typeof result.score_reasons === "string" ? result.score_reasons : "";

  return result;
}

// ---------------- Exhibitor Mode (preview) ----------------
// Mirrors identifyVendor above, but scans the OTHER direction: an exhibitor persona
// scanning an attendee's badge/card, or another exhibitor's booth, scored against what
// THIS exhibitor is looking for (exhibitor_persona.lookingFor) instead of buyer goals.
const LEAD_PROMPT_HEADER = (scanType) => `You're looking at a photo taken at ${EVENT_BLURB}.
This photo was taken by someone staffing an exhibitor booth, of ${scanType === "exhibitor"
    ? "another exhibitor's booth, sign, or logo — a potential partner, not a buyer."
    : "an attendee's badge, business card, or the attendee themselves — someone who just stopped by their booth."}

1. Identify the ${scanType === "exhibitor" ? "company/brand" : "person (and their company, if shown)"}
   in the photo, as best you can from the image.
2. Use the web_search tool to look up what's actually current about them right now — don't rely
   only on what you already know. ${scanType === "exhibitor"
    ? "Search for their flagship product, company stage/size, and any notable recent news."
    : "Search for their public professional background — role, company, what that company does — from what's publicly findable (e.g. a LinkedIn presence), if anything surfaces."}
3. Write ONE short, plain sentence for each field below, grounded in what you actually found. If
   a search comes back empty or you can't identify them with confidence, say so honestly in that
   field instead of guessing.`;

function buildLeadScoreInstructions(lookingForList, scanType) {
  const hasTargeting = lookingForList.length > 0;
  const who = scanType === "exhibitor" ? "potential partner" : "lead";
  const openLine = hasTargeting
    ? `Compute an "Emblemic Score" from 0-100: how strong a ${who} this is worth prioritizing as a follow-up, weighed against what this exhibitor is looking for:\n   ${lookingForList.map((g) => `- ${g}`).join("\n   ")}`
    : `Compute an "Emblemic Score" from 0-100 rating general follow-up worth as a ${who}. This exhibitor hasn't set specific targeting yet, so score on general signal quality — a real, findable, active ${scanType === "exhibitor" ? "company" : "person/company"} scores higher than one you couldn't pin down.`;
  return `
4. ${openLine}
   This is a first-pass score — don't overclaim precision; a plain, defensible estimate is right.
   Also write score_label as a short 2-4 word priority tag (e.g. "Strong match", "Worth a look",
   "Low priority", "Not enough signal") and score_reasons as ONE sentence grounded in what you
   actually found.`;
}

const LEAD_PROMPT_FOOTER = (scanType) => `
After you've searched, reply with ONLY a JSON object as your final message, no other text, in
exactly this shape:
{"name": string, "confidence": "high"|"medium"|"low"|"unknown",
 "detail": string, "background": string, "find_them": string, "why_follow_up": string,
 "score": number, "score_label": string, "score_reasons": string}

Field meanings — name: the ${scanType === "exhibitor" ? "company/brand" : "person's name (plus their company, if you found it)"}.
detail: ${scanType === "exhibitor" ? "their flagship product or category" : "their role and company, as best identified"}.
background: ${scanType === "exhibitor" ? "company stage/size if found, otherwise say it's privately held with no further detail found" : "what's publicly findable about their professional background, or say honestly that nothing turned up"}.
find_them: how you'd typically track this ${scanType === "exhibitor" ? "company" : "person"} down afterward (company site, LinkedIn, etc), or where they're based.
why_follow_up: one compelling, honestly-grounded sentence on why this could be worth a follow-up.`;

async function identifyLead(imageBuffer, mimeType, lookingFor, scanType) {
  const type = scanType === "exhibitor" ? "exhibitor" : "attendee";
  const lookingForList = Array.isArray(lookingFor) ? lookingFor.filter(Boolean) : [];
  const prompt = LEAD_PROMPT_HEADER(type) + buildLeadScoreInstructions(lookingForList, type) + LEAD_PROMPT_FOOTER(type);

  const body = {
    model: MODEL,
    thinking: THINKING,
    max_tokens: 1300,
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: mimeType, data: imageBuffer.toString("base64") } },
          { type: "text", text: prompt },
        ],
      },
    ],
  };

  const res = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Anthropic API ${res.status}: ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  // Final text block across all content (tool_use rounds included) — take the last text
  // block, same reasoning as identifyVendor above: that's the answer after any web_search
  // rounds, not commentary that came before a tool call.
  const textBlocks = (data.content || []).filter((b) => b.type === "text");
  const lastText = textBlocks.length ? textBlocks[textBlocks.length - 1].text : "";
  const result = parseJsonLoose(lastText);
  let score = Number(result.score);
  if (!Number.isFinite(score)) score = null;
  else score = Math.max(0, Math.min(100, Math.round(score)));
  result.score = score;
  result.score_label = typeof result.score_label === "string" ? result.score_label : "";
  result.score_reasons = typeof result.score_reasons === "string" ? result.score_reasons : "";
  result.name = typeof result.name === "string" ? result.name : "";
  result.confidence = typeof result.confidence === "string" ? result.confidence : "unknown";

  return result;
}

// ---------------- Attendee <-> attendee matchmaking ----------------
// Mirrors identifyVendor's two-sided scoring (buyer's own LinkedIn/company vs. the target),
// but the target here is a fellow attendee met on the show floor, not a vendor booth — so
// the identification prompt and JSON shape both describe a PERSON, matching identifyLead's
// output fields for reuse on the frontend (name/detail/background/find_them/why_follow_up).
const PEER_PROMPT_HEADER = `You're looking at a photo taken at ${EVENT_BLURB}.
This photo was taken by one attendee of another attendee they just met on the show floor — their
badge, business card, or the person themselves. This is peer-to-peer networking, not a vendor or
exhibitor booth.

1. Identify the person (and their company/role, if shown or findable), as best you can from
   the image.
2. Use the web_search tool to look up what's actually current about them right now — their
   public professional background (role, company, what that company does), from whatever's
   publicly findable (e.g. a LinkedIn presence). Don't rely only on what you already know.
3. Write ONE short, plain sentence for each field below, grounded in what you actually found.
   If a search comes back empty or you can't identify them with confidence, say so honestly
   in that field instead of guessing.`;

const PEER_BUYER_CONTEXT_STEP = (linkedinUrl, companyName) => `
2b. Also use web_search to learn about the SCANNER (the person taking this photo), so the score
    reflects how well this connection fits THEM specifically, not just a generic read on the
    other person:
    ${linkedinUrl ? `- Their LinkedIn profile: ${linkedinUrl} — note their public headline/experience if the search surfaces it.\n    ` : ""}${companyName ? `- Their company: ${companyName} — look up what this company actually does.\n    ` : ""}If a search comes back empty or the profile isn't publicly visible, say so plainly in
    score_reasons rather than inventing background.`;

function buildPeerScoreInstructions(goalsList, hasBuyerContext) {
  const hasGoals = goalsList.length > 0;
  const bullets = [];
  if (hasGoals) {
    bullets.push(`the scanner's own stated goals for this show:\n   ${goalsList.map((g) => `- ${g}`).join("\n   ")}`);
  }
  if (hasBuyerContext) {
    bullets.push(`whether this person's actual role/company meaningfully complements what you found about the scanner's own background/company in step 2b — a specific two-sided read, not just "this seems like a nice person"`);
  }
  bullets.push(`general signal quality — someone real, findable, and clearly connected to a relevant company or role scores higher than someone you couldn't pin down`);

  const openLine = hasGoals || hasBuyerContext
    ? `Compute an "Emblemic Score" from 0-100: how strong a connection this is worth following up on. Weigh:`
    : `Compute an "Emblemic Score" from 0-100 rating general follow-up worth. The scanner hasn't set goals or shared their own background yet, so score on:`;

  return `
4. ${openLine}
   ${bullets.map((b) => `- ${b}`).join("\n   ")}
   This is a first-pass score — don't overclaim precision; a plain, defensible estimate is right.
   Also write score_label as a short 2-4 word priority tag (e.g. "Strong match", "Worth a look",
   "Low priority", "Not enough signal") and score_reasons as ONE sentence grounded in what you
   actually found${hasBuyerContext ? ", naming the two-sided fit specifically when it meaningfully affected the score" : ""}.`;
}

const PEER_PROMPT_FOOTER = `
After you've searched, reply with ONLY a JSON object as your final message, no other text, in
exactly this shape:
{"name": string, "confidence": "high"|"medium"|"low"|"unknown",
 "detail": string, "background": string, "find_them": string, "why_follow_up": string,
 "score": number, "score_label": string, "score_reasons": string}

Field meanings — name: the person's name (plus their company, if you found it). detail: their
role and company, as best identified. background: what's publicly findable about their
professional background, or say honestly that nothing turned up. find_them: how you'd typically
track this person down afterward (LinkedIn, company site, etc). why_follow_up: one compelling,
honestly-grounded sentence on why this connection could be worth following up.`;

async function identifyPeer(imageBuffer, mimeType, goals, buyerContext) {
  const goalsList = Array.isArray(goals) ? goals.filter(Boolean) : [];
  const linkedinUrl = (buyerContext && buyerContext.linkedinUrl) || "";
  const companyName = (buyerContext && buyerContext.companyName) || "";
  const hasBuyerContext = !!(linkedinUrl || companyName);

  const buyerContextStep = hasBuyerContext ? PEER_BUYER_CONTEXT_STEP(linkedinUrl, companyName) : "";
  const scoreInstructions = buildPeerScoreInstructions(goalsList, hasBuyerContext);
  const prompt = PEER_PROMPT_HEADER + buyerContextStep + scoreInstructions + PEER_PROMPT_FOOTER;

  const body = {
    model: MODEL,
    thinking: THINKING,
    max_tokens: 1300,
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: mimeType, data: imageBuffer.toString("base64") } },
          { type: "text", text: prompt },
        ],
      },
    ],
  };

  const res = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Anthropic API ${res.status}: ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  const textBlocks = (data.content || []).filter((b) => b.type === "text");
  const lastText = textBlocks.length ? textBlocks[textBlocks.length - 1].text : "";
  const result = parseJsonLoose(lastText);
  let score = Number(result.score);
  if (!Number.isFinite(score)) score = null;
  else score = Math.max(0, Math.min(100, Math.round(score)));
  result.score = score;
  result.score_label = typeof result.score_label === "string" ? result.score_label : "";
  result.score_reasons = typeof result.score_reasons === "string" ? result.score_reasons : "";
  result.name = typeof result.name === "string" ? result.name : "";
  result.confidence = typeof result.confidence === "string" ? result.confidence : "unknown";

  return result;
}

function parseJsonLoose(text) {
  if (!text) throw new Error("empty_completion");
  try {
    return JSON.parse(text);
  } catch (e) {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      try { return JSON.parse(fenced[1]); } catch (e2) { /* fall through */ }
    }
    const start = text.search(/[{[]/);
    const endBrace = text.lastIndexOf("}");
    const endBracket = text.lastIndexOf("]");
    const end = Math.max(endBrace, endBracket);
    if (start !== -1 && end !== -1 && end > start) {
      try { return JSON.parse(text.slice(start, end + 1)); } catch (e3) { /* fall through */ }
    }
    throw new Error("invalid_json: " + text.slice(0, 200));
  }
}

async function askQuestion(question) {
  const prompt = `You're a concise, well-informed event-industry assistant helping someone prepare for
${EVENT_BLURB}.
Use the web_search tool if it would help answer accurately — the event is close enough that real,
current details may exist online now. Answer in 3-5 short sentences, plainly, no headers or bullet
lists.\n\nQuestion: ${question}`;

  return callAnthropic({
    model: MODEL,
    thinking: THINKING,
    max_tokens: 700,
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [{ role: "user", content: prompt }],
  });
}

// Drafts a short, specific meeting-request message for the "+ Meeting" flow on the home
// screen — grounded in whatever the buyer actually has on this company (a real scan's
// score/product/why-follow-up, or just category/tagline for a pre-scan suggested
// supplier) plus the buyer's own goals, so it reads as a real reason to talk rather than
// generic outreach. No web_search here — everything it needs is already known, so this
// stays fast and cheap.
async function draftMeetingMessage(company, context, profileRow) {
  const ctx = context || {};
  const buyerName = (profileRow && profileRow.name) || "";
  const buyerRole = (profileRow && profileRow.role) || "";
  const goals = profileRow && Array.isArray(profileRow.goals) ? profileRow.goals.filter(Boolean) : [];

  const score = Number(ctx.score);
  const lines = [];
  if (Number.isFinite(score)) {
    lines.push(`Emblemic Score: ${score}/100${ctx.scoreLabel ? ` (${ctx.scoreLabel})` : ""}.${ctx.scoreReasons ? ` Why: ${ctx.scoreReasons}` : ""}`);
  }
  if (ctx.product) lines.push(`What they do: ${ctx.product}.`);
  if (ctx.whyFollowUp) lines.push(`Why follow up: ${ctx.whyFollowUp}.`);
  if (ctx.category) lines.push(`Category: ${ctx.category}.`);
  if (ctx.tagline) lines.push(`Their own tagline: ${ctx.tagline}.`);
  if (goals.length) lines.push(`The buyer's goals for this show: ${goals.join("; ")}.`);

  const prompt = `Write a short, genuine meeting-request message from someone at ${EVENT_NAME} to a
company they just scanned on the show floor, asking for a follow-up conversation. Base the specific
ask on their own stated goals and the context below — don't assume this is a sales inquiry or a
purchase; let the goals determine whether this reads as interest in becoming a customer, a
partnership conversation, an investor/corp-dev conversation, or something else. 2-3 sentences, plain
and specific — reference the actual reason for interest below rather than generic flattery, and
don't overclaim or invent details beyond what's given. No greeting or sign-off boilerplate (no
"Dear..." or "Best regards" — this gets pasted straight into a chat or DM). Write it in first person.

From: ${buyerName || "Someone at the show"}${buyerRole ? `, ${buyerRole}` : ""}.
Company scanned: ${company}.
${lines.join("\n")}

Reply with ONLY the message text — no quotes, no other commentary.`;

  return callAnthropic({
    model: MODEL,
    thinking: THINKING,
    max_tokens: 220,
    messages: [{ role: "user", content: prompt }],
  });
}

// Drafts a short promo caption for the Instagram/Facebook share-sheet composer in the
// Event > Community tab. The event hashtag is appended client-side, not here, so this
// never needs to know or repeat it.
async function draftSocialCaption(platform, note) {
  const platformName = platform === "facebook" ? "Facebook" : "Instagram";
  const context = note
    ? `They want it to mention: ${note}.`
    : "Keep it general — booth-hopping, good conversations, sourcing new suppliers.";
  const prompt = `Write ONE short, upbeat promo caption (max 2 sentences, no hashtags — one gets added
separately) for a ${platformName} post from someone attending ${EVENT_NAME}. ${context} Plain and
human, not corporate-sounding. Reply with ONLY the caption text — no quotes, no hashtags, no other
commentary.`;

  return callAnthropic({
    model: MODEL,
    thinking: THINKING,
    max_tokens: 120,
    messages: [{ role: "user", content: prompt }],
  });
}

module.exports = { identifyVendor, identifyLead, identifyPeer, askQuestion, draftMeetingMessage, draftSocialCaption };
