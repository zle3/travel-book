# node:22.24.0-alpine3.25, pinned by digest (2026-12-13; was 22.23.5-alpine3.23)
# No build step and no runtime dependencies: Node 22 runs the TypeScript directly (type stripping) and ships node:sqlite.
FROM node@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498
ENV NODE_ENV=production NODE_NO_WARNINGS=1
WORKDIR /app
COPY package.json ./
# npm, npx, corepack and yarn are not used at run time: removed, so their bundled packages are not in the image
# (CVE-2026-137199, cross-spawn 7.0.6 inside npm: no npm or Node release ships the fix yet).
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
COPY src ./src
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8787
CMD ["node", "src/main.ts"]
