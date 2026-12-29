FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates poppler-utils tesseract-ocr-eng tesseract-ocr-rus tesseract-ocr ffmpeg \
    && apt-get clean && rm -r /var/lib/apt/lists/*
WORKDIR /app
COPY libtdjson.so /app/libtdjson.so
COPY service/node_modules ./node_modules
COPY service/package.json ./package.json
COPY service/dist ./dist
COPY bootstrap.mjs ./bootstrap.mjs
ENV NODE_ENV=production MB_TDJSON=/app/libtdjson.so MB_CONNECTORS_ROOT=/var/lib/meridian
RUN node --input-type=module -e 'import * as tdl from "tdl";tdl.configure({tdjson:process.env.MB_TDJSON});console.log(tdl.execute({_: "getTextEntities",text:""})._);'
USER node
HEALTHCHECK --interval=15s --timeout=5s --retries=3 --start-period=45s CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.MB_CONNECTORS_PORT+'/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "bootstrap.mjs"]
