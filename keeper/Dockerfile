# The keeper as one bundled file (built by `pnpm keeper:bundle`), no node_modules needed.
FROM node:26-slim
WORKDIR /app
COPY dist/keeper.cjs .
ENV NODE_ENV=production
CMD ["node", "keeper.cjs"]
