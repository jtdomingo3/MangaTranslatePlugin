console.log('%c[Manga Translate] Groq-Only Service Worker Started.', 'color: #10b981; font-weight: bold; font-size: 14px;');

// Handle Referer spoofing for Rawkuma/Manga sites
chrome.runtime.onInstalled.addListener(async () => {
  const oldRules = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: oldRules.map(r => r.id),
    addRules: [{
      id: 1,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Referer', operation: 'set', value: 'https://rawkuma.net/' },
          { header: 'Origin', operation: 'remove' }
        ]
      },
      condition: {
        urlFilter: '*rawkuma.net/wp-content/uploads/*',
        resourceTypes: ['xmlhttprequest']
      }
    }]
  });
});

// REQUEST QUEUE SYSTEM with smart rate-limit handling
const requestQueue = [];
let isProcessing = false;

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'CALL_GEMINI') {
    requestQueue.push({ payload: request.payload, resolve: sendResponse });
    processQueue();
    return true;
  }
});

/**
 * Parse the retry delay from a Groq rate limit error message.
 * e.g. "Please try again in 914ms" → 914, "try again in 5.56s" → 5560
 */
function parseRetryDelay(errorMessage) {
  const match = errorMessage.match(/try again in ([\d.]+)(ms|s)/i);
  if (match) {
    const value = parseFloat(match[1]);
    const unit = match[2].toLowerCase();
    return unit === 's' ? value * 1000 : value;
  }
  return null;
}

async function processQueue() {
  if (isProcessing || requestQueue.length === 0) return;
  isProcessing = true;

  while (requestQueue.length > 0) {
    const { payload, resolve } = requestQueue.shift();
    const MAX_RETRIES = 3;
    let success = false;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        console.log(`[MangaTranslate] Processing image (attempt ${attempt}/${MAX_RETRIES}). Queue: ${requestQueue.length}`);
        const result = await handleGroqCall(payload);
        resolve(result);
        success = true;
        break; // Success, move to next image
      } catch (error) {
        const isRateLimit = error.message.includes('429') ||
          error.message.toLowerCase().includes('rate_limit') ||
          error.message.toLowerCase().includes('rate limit');

        if (isRateLimit && attempt < MAX_RETRIES) {
          // Parse exact retry delay from Groq's error message
          const retryDelay = parseRetryDelay(error.message) || 10000;
          const waitMs = retryDelay + 2000; // Add 2s buffer
          console.log(`[MangaTranslate] Rate limited. Waiting ${Math.round(waitMs / 1000)}s before retry ${attempt + 1}...`);
          await new Promise(r => setTimeout(r, waitMs));
          continue; // Retry
        }

        // Final attempt failed or non-rate-limit error
        console.error(`[MangaTranslate] Request failed (attempt ${attempt}):`, error.message);
        resolve({ error: error.message });
        break;
      }
    }

    // Wait between images to avoid hitting TPM limits
    // Groq free tier: 30,000 TPM, each image ~3,000 tokens = max ~10/min
    // Wait 8s between successful requests to stay well under limits
    if (requestQueue.length > 0) {
      const waitTime = success ? 8000 : 15000; // Wait longer after errors
      console.log(`[MangaTranslate] Waiting ${waitTime / 1000}s before next image...`);
      await new Promise(r => setTimeout(r, waitTime));
    }
  }

  isProcessing = false;
}

async function handleGroqCall({ imageUrl, base64 }) {
  const storage = await chrome.storage.local.get('groqKey');
  const apiKey = storage.groqKey;

  let base64Data;
  let mimeType;

  if (base64) {
    base64Data = base64;
    mimeType = base64.split(';')[0].split(':')[1];
  } else {
    const response = await fetch(imageUrl);
    if (!response.ok) throw new Error(`Fetch Error: ${response.status}`);
    const blob = await response.blob();
    base64Data = await new Promise(r => {
      const reader = new FileReader();
      reader.onloadend = () => r(reader.result);
      reader.readAsDataURL(blob);
    });
    mimeType = blob.type || 'image/png';
  }

  const pureBase64 = base64Data.split(',')[1];
  const prompt = `Task: Manga OCR & Translation

You are analyzing a single manga page image. Detect ALL Japanese text in speech bubbles, thought bubbles, narration boxes, and sound effects.

For each text block:
1. Read the Japanese text exactly.
2. Translate it to natural, conversational English.
3. Provide a TIGHT bounding box [ymin, xmin, ymax, xmax] that covers ONLY the text area.

Coordinate system:
- Values range from 0 to 1000
- (0, 0) = top-left corner of the image
- (1000, 1000) = bottom-right corner of the image
- ymin/ymax = vertical (top/bottom)
- xmin/xmax = horizontal (left/right)

CRITICAL RULES for bounding boxes:
- The box MUST tightly wrap the text content, matching the speech bubble or text area boundaries.
- Do NOT include large margins, empty white space, or surrounding artwork.
- Each distinct speech bubble or text area should be a separate element.
- For vertical Japanese text, the box should be tall and narrow.

Return ONLY valid JSON, no other text.
Output format: {"text_elements": [{"japanese_text": "...", "english_translation": "...", "box_2d": [ymin, xmin, ymax, xmax]}]}`;

  const models = ['meta-llama/llama-4-scout-17b-16e-instruct'];
  let lastError = '';

  for (const model of models) {
    try {
      console.log(`[MangaTranslate] Using Groq Model: ${model}`);
      const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          "model": model,
          "messages": [
            {
              "role": "user",
              "content": [
                { "type": "text", "text": prompt },
                { "type": "image_url", "image_url": { "url": `data:${mimeType};base64,${pureBase64}` } }
              ]
            }
          ],
          "response_format": { "type": "json_object" },
          "temperature": 0.1
        })
      });

      if (!res.ok) {
        const err = await res.json();
        lastError = err.error?.message || 'Groq Error';
        if (res.status === 429) throw new Error(`RATE_LIMIT: ${lastError}`);
        continue;
      }

      const data = await res.json();
      const text = data.choices[0].message.content;
      return JSON.parse(cleanJsonResponse(text));
    } catch (e) {
      lastError = e.message;
      if (e.message.includes('RATE_LIMIT')) throw e;
    }
  }

  throw new Error(lastError || 'Groq failed');
}

function cleanJsonResponse(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end !== -1) return text.substring(start, end + 1);
  return text.trim();
}
