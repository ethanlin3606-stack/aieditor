# Video dead-space cutter

A web page that removes the silent pauses from talking videos.

- **Finds the silences** in your video and proposes cuts. You review each one and approve or decline it.
- **Adds captions** for free, generated inside your browser.
- **Exports** the finished video.
- **Nothing is uploaded.** Your videos never leave your computer or phone.

## Which browsers work

- **Full mode:** desktop Chrome and Edge (they can save big files straight to disk). Long videos are fine.
- **Light mode:** other browsers, including Safari, Firefox and phones. The finished video is written to the browser's private storage (in memory only where that is missing) and then offered through Save/Share; the temporary copy is removed after sharing. The **output is capped at 15 minutes**. The page warns you as soon as you add a longer video, and you can cut it down to fit.

## First caption run

The first time you make captions, the browser downloads a speech model (about 80 MB, smaller on phones). It is saved afterwards, so later runs start straight away.

While a video waits for captions, its sound (about 2 MB per minute) is kept in the browser's private storage, so captioning doesn't have to read the video again. It is removed once the captions are made (kept if some stretch couldn't be transcribed), when the video is finished or removed, and leftovers after a day. If part of the sound can't be transcribed, captioning carries on and says which stretch has no captions; if none of it can, the step fails and Retry tries again.

## Run it on your computer

You need Node.js and ffmpeg (ffmpeg is only used to make test videos).

```
cd editor
npm ci            # install, once
npm run dev       # start the page (the address is printed)
npm test          # quick unit tests
npm run e2e       # full browser tests (needs Playwright's Chromium: npx playwright install chromium)
```

The slow check feeds a generated 60-minute video through the analysis and confirms memory stays under 300 MB:

```
npm run e2e:slow
```

The real-model check downloads the speech model (`onnx-community/whisper-base_timestamped`, and
`onnx-community/whisper-tiny_timestamped` for light mode) from huggingface.co and transcribes a generated
spoken clip. It needs espeak-ng (`apt-get install espeak-ng`) and network access; CI runs it on every pull request and on pushes to main:

```
npm run e2e:realmodel
```

## Put it online (GitHub Pages)

1. In the GitHub repository, open **Settings -> Pages**.
2. Under **Source**, choose **GitHub Actions**.
3. The site appears after the next push to `main`, at `https://<owner>.github.io/aieditor/`.

Every pull request runs the tests automatically; only pushes to `main` publish the site.
