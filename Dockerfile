FROM node:20-alpine

WORKDIR /app

# git untuk npm + ffmpeg untuk convert sticker
RUN apk add --no-cache git openssh ffmpeg python3 py3-pip \
  && pip3 install --no-cache-dir -U yt-dlp --break-system-packages

COPY package.json ./
RUN npm install --omit=dev

COPY . .

EXPOSE 3015
ENV PORT=3015

CMD ["npm", "start"]
