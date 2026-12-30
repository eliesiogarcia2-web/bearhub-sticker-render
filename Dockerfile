FROM node:20-bookworm-slim

# ffmpeg (libvpx-vp9 + librsvg p/ rasterizar o SVG) e fonte bold p/ os textos
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-noto-core ca-certificates python3 python3-pil python3-numpy \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json server.js animate.py ./

USER node
# Render injeta PORT; Hugging Face Spaces usa 7860 (defina PORT=7860 nas variáveis)
ENV PORT=10000
EXPOSE 10000
CMD ["node", "server.js"]
