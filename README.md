# Blue Viral Beta — Unit 1

Vertical 9:16 Career Story video generation platform built around a three-step workflow:

1. Create or select a primary character and persist its Character ID.
2. Generate an 8-second-per-scene storyboard using that character.
3. Save a queue snapshot before dispatching to Google Flow or Grok.

## Local Development

Run the web app and local bridge in separate terminals:

```bash
npm install
npm run db:migrate:local
npm run dev
npm run dev:bridge
```

For production preview on Windows (Cloudflare Workers preview runtime):

```bash
npm run build
npm start
```

Open `http://localhost:3000` (configurable via `PORT` environment variable) and load the unpacked Chrome extension from `extension/`.
