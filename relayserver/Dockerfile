FROM node:24-alpine
WORKDIR /app
COPY --chmod=644 package*.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --chmod=644 main.js server.js ./
USER node
EXPOSE 8787
CMD ["node", "main.js"]
