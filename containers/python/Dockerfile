FROM python:3.11-alpine

RUN apk add --no-cache coreutils && \
    addgroup -S runner && adduser -S runner -G runner
USER runner

WORKDIR /app
ENTRYPOINT ["python"]
