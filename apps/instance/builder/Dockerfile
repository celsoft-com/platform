# The throwaway machine an app is built in, and another, never the same one, that its database is
# migrated on. Neither holds the instance's credentials: the first gets the app's source and a one-hour
# token for uploading its static files, the second the app's migrations and its database's address.
FROM node:24-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && mkdir -p /work && chown node:node /work
WORKDIR /builder
# The Dockerfile too: the machine says which version it is by hashing both.
COPY Dockerfile server.mjs ./
# Not root: some builds and tests, such as an embedded Postgres, refuse to run as root.
USER node
ENV CI=1
EXPOSE 8080
CMD ["node", "server.mjs"]
