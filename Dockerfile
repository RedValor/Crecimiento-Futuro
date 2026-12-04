FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY . .
ENV NODE_ENV=production
EXPOSE 3000
# La base de datos vive en /app/data (monta un disco/volumen persistente ahí)
CMD ["sh", "-c", "node seed.js --if-empty || true; node import-once-jennifer.js || true; node import-once-mayra.js || true; node import-once-daniel.js || true; node import-once-virginia.js || true; node import-once-nathanael.js || true; node import-once-jorge.js || true; node import-once-rafaela.js || true; node import-once-luis.js || true; node import-once-contactos-jennifer.js || true; node import-once-directorios.js || true; node server.js"]
