FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy only runtime source and database migrations (never copy destructive scripts or logs)
COPY --chown=node:node src/ ./src/
COPY --chown=node:node migrations/ ./migrations/

# Run as unprivileged user (HI-19)
USER node

EXPOSE 3001

CMD ["node", "src/server.js"]
