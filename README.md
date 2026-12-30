# Daily Tarot

A small local website for question-led tarot readings. Each question asks LiteLLM's `gpt-6-luna` alias to select a spread, draws fresh cards with upright or reversed orientation, creates a unique conversation/topic identity for the reading, and asks the dedicated tarot agent through LobeHub’s signed Custom Webhook. If interpretation fails, the cards remain on screen and retry reuses the same cards and conversation/topic ID.

## Run locally

Requirements: Node.js 20 or newer. No npm packages are needed.

```sh
cp .env.example .env
# Set the LobeHub webhook credentials and LiteLLM key in .env.
npm start
```

Open <http://127.0.0.1:3000>. The server binds only to `127.0.0.1`. Set `PORT` to use another local port.

## Environment

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `LOBEHUB_BOT_ID` | Yes | — | LobeHub Custom Webhook bot ID. |
| `LOBEHUB_WEBHOOK_SECRET` | Yes | — | Shared secret used to sign webhook requests. |
| `LOBEHUB_TAROT_AGENT_ID` | No | `agt_example` | Agent used to interpret readings. |
| `LOBEHUB_BASE_URL` | No | `https://chat.example.invalid` | LobeHub origin. |
| `LOBEHUB_WEBHOOK_OWNER_ID` | No | `demo-user` | User ID attached to the direct webhook message. |
| `LITELLM_API_KEY` | Yes | — | LiteLLM bearer key allowed to call the decision model. |
| `LITELLM_BASE_URL` | No | `https://llm.example.invalid` | LiteLLM origin; spread decisions append `/v1/decisions`. |
| `LITELLM_DECISION_MODEL` | No | `gpt-6-luna` | LiteLLM model alias for spread selection. |
| `PORT` | No | `3000` | Local HTTP port. |

Set both service URLs in .env to your own endpoints. Configure a LobeHub Custom Webhook bot ID and shared secret. The LiteLLM virtual key needs access to the `gpt-6-luna` alias. Credentials stay on the Node server in `.env`; they are never sent to the browser.

## API contract and topic behavior

Every new draw gets a UUID `conversationId`, also returned as `topicId` for retries. The server POSTs a direct `type: "message"` payload to `/api/agent/webhooks/custom/{botId}` with the reading input as message text. It signs the exact serialized JSON body with HMAC-SHA256 over `${timestamp}.${rawBody}`, sending `x-lobehub-signature: v1={hex}` and `x-lobehub-timestamp`.

If the webhook response contains a non-placeholder `reply`, `content`, or `result.content`, that is returned immediately. Otherwise the server polls `GET /api/agent/webhooks/custom/{botId}/messages?conversationId={id}&isDirect=true`; the signature covers the exact pathname plus query string, and uses the same two signature headers. It selects the latest assistant/bot message following the submitted message, ignoring empty and `...` placeholders. Retries reuse the saved `conversationId`/`topicId` and exact cards. History polling works without a public callback URL, though the bot/deployment must expose this signed history route and return the conversation's messages.
Spread selection uses LiteLLM's `POST /v1/decisions` endpoint with `model`, the user's question in `input`, and a named `spread` choice question offering `daily`, `situation`, and `deepDive`. The server reads the matching choice from `answers` and rejects values outside those three spreads. Configure the model alias for your LiteLLM virtual key.

## Spreads and retries

- **One-card daily:** Guidance for today.
- **Situation / challenge / advice:** Situation, Challenge, Advice.
- **Cross / deep dive:** Present, Challenge, Foundation / past, Near future, Outcome / advice.

The browser calls `/api/draw` for the cards, then `/api/interpret` while dealing. Each draw uses distinct cards. `/api/reading` chooses a spread and draws once. `/api/interpret` validates and interprets the submitted same cards and topic ID without choosing or drawing again.

## Create the reading agent in LobeHub

Configure your LobeHub webhook bot to route messages to your reading agent with tools disabled.

`interpretReading` in `server.mjs` sends the complete prompt on every reading and retry. The reader interprets the spread in context and leaves the conclusion to the person asking.

## Checks

Run `node --test tests/app.test.mjs`. Tests mock LiteLLM and LobeHub HTTP calls and make no real API requests.

## Artwork

The 78 local JPEGs in `public/cards` are Pamela Colman Smith’s Rider–Waite–Smith illustrations from [sixseeds/tarot-api](https://github.com/sixseeds/tarot-api/tree/71825eed74683305b139a669b23ca5dc12f76857/cards). The faces and `public/back.jpg` were resized to 600px wide. The face filenames match the lowercase, hyphenated names in `deck.json`.
