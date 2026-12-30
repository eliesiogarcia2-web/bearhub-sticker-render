# Bear Hub — microserviço de figurinhas animadas

Gera o pack de 8 figurinhas animadas em vídeo no padrão exato de
**Video Stickers do Telegram**: `.webm` VP9 (`libvpx-vp9`), sem áudio,
fundo transparente (`yuva420p`), 512×512, 30 fps, 2,5 s, cada arquivo
obrigatoriamente abaixo de 256 KB (o serviço reduz a qualidade sozinho
se passar de 240 KB).

Templates: `GM`, `LFG!`, `PUMP`, `TO THE MOON`, `VOTE`, `HOLD`,
`BULLISH`, `100X` — logo do token em selo circular com contorno
branco/neon `#52FA32`, tipografia bold e curvas suaves (ease-in-out).

Sem dependências npm: Node ≥ 18 + `ffmpeg` (com `librsvg` e `libvpx-vp9`).

## API

### `GET /health`
```json
{ "ok": true }
```

### `POST /render-pack`
Header obrigatório: `X-Sticker-Secret: <STICKER_RENDER_SECRET>`

Entrada:
```json
{ "symbol": "MOCHI", "logoUrl": "https://...", "brandName": "Bear Hub" }
```
(`logoBase64` opcional, só para testes locais sem URL pública.)

Saída:
```json
{
  "symbol": "MOCHI",
  "stickers": [
    { "emoji": "☀️", "name": "gm", "bytes": 123456, "webmBase64": "..." }
  ]
}
```

Um render por vez (fila interna) para proteger o free tier.

### `POST /animate-pack` (preferido)
Anima as 10 artes ilustradas que o `/stickers` já gera, preservando 100% da
arte (sem círculo/pílula/texto novo). Header `X-Sticker-Secret` obrigatório.

Entrada (PNG/WebP transparente 512x512 em base64, tipos `gm, gn, lfg, hodl,
wagmi, pump, rekt, dyor, fud, moon`):
```json
{ "stickers": [ { "type": "gm", "imageBase64": "..." } ] }
```
(ou `{ "images": { "gm": "<base64>", ... } }`)

Saída: `{ "stickers": [ { "emoji", "name", "bytes", "webmBase64" } ] }` —
WebM VP9 transparente (`yuva420p`), 512x512, 30fps, 2.5s, < 256 KB cada.
Motor em `animate.py` (Python + Pillow + numpy + ffmpeg, já no Dockerfile).

## Rodar local

```bash
STICKER_RENDER_SECRET=teste PORT=10000 node server.js
curl localhost:10000/health
curl -X POST localhost:10000/render-pack \
  -H 'Content-Type: application/json' -H 'X-Sticker-Secret: teste' \
  -d '{"symbol":"YEE","logoUrl":"https://.../logo.png","brandName":"Bear Hub"}'
```

## Deploy gratuito

### Render (Free)
1. Suba esta pasta para um repositório Git (ou use "Deploy an existing image").
2. Render → **New → Web Service** → conecte o repositório.
3. Runtime: **Docker** (o `Dockerfile` já está pronto). Plano: **Free**.
4. Em **Environment**, adicione `STICKER_RENDER_SECRET` com um valor
   longo e aleatório (o mesmo que vai nas variáveis do Worker).
5. Deploy e teste `https://SEU-SERVICO.onrender.com/health`.

> O free tier dorme após ~15 min sem uso: a primeira chamada pode levar
> ~30–60 s. O Worker deve usar timeout generoso e avisar o usuário.

### Hugging Face Spaces (Docker)
1. Crie um Space com SDK **Docker** e envie `Dockerfile`, `server.js`,
   `package.json`.
2. Em **Settings → Variables and secrets**: `STICKER_RENDER_SECRET` e
   `PORT=7860`.
3. A URL pública do Space vira o `STICKER_RENDER_URL` do Worker.
