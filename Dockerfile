ARG NODE_IMAGE
FROM ${NODE_IMAGE} AS build
WORKDIR /oa
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && rm -f dist/cli.js dist/cli.js.map dist/mcp-server/server.js dist/mcp-server/server.js.map

FROM ${NODE_IMAGE} AS service
ENV NODE_ENV=production
WORKDIR /oa
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /oa/dist ./dist
COPY skills ./skills
USER node
ENTRYPOINT ["node", "dist/service/main.js"]
