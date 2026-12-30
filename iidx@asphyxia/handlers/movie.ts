import { createWriteStream, existsSync } from "fs";
import { mkdir, rename, rm } from "fs/promises";
import { createServer, IncomingMessage, ServerResponse } from "http";
import { join } from "path";
import { pipeline } from "stream";

const localHost = "127.0.0.1";
const uploadPath = "/movie-upload";
const recordingsDir = join(__dirname, "..", "recordings");
const session = "12345";
const videoRoute = new RegExp(
  `^/movie/sessions/${session}/videos/[^/]+/(begin-upload|end-upload)$`
);

let localMovieUrl: Promise<string> | undefined;

export const movieUploadUrl = async (): Promise<string | undefined> => {
  // a configured remote endpoint always takes precedence
  const remoteUrl = String(U.GetConfig("MovieUpload") || "").trim();
  if (remoteUrl) return remoteUrl;
  if (!U.GetConfig("LocalPlayRecord")) return undefined;

  // share the pending startup across concurrent pc.common requests
  if (!localMovieUrl) {
    localMovieUrl = startMovieServer();
  }
  return localMovieUrl;
};

function startMovieServer(): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("request", handleMovieRequest);

    server.on("error", (err) => {
      localMovieUrl = undefined;
      console.error("IIDX Play Record listener failed:", err);
      reject(err);
    });

    // let the OS choose an available loopback port
    server.listen(0, localHost, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        localMovieUrl = undefined;
        reject(new Error("IIDX Play Record listener has no TCP address"));
        return;
      }

      server.unref();

      // note that we always send localhost to the client, which means asphyxia
      // MUST be running on the same machine; if it's accessed remotely, the
      // client will talk to its localhost which probably does not exist
      //
      // this is a limitation of current implementation; this could be expanded
      // in the future to allow remote access, but it may require changes to
      // asphyxia core
      resolve(`http://${localHost}:${address.port}/movie/`);
    });
  });
}

function handleMovieRequest(req: IncomingMessage, res: ServerResponse) {
  const path = (req.url || "").split("?")[0];
  req.on("error", (err) => console.error("IIDX Play Record request failed:", err));

  if (req.method === "PUT" && path === uploadPath) {
    return saveMovie(req, res);
  }

  req.resume();
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method === "GET" && path === "/movie/server/status") {
    return res.end("null");
  }

  if (req.method === "POST") {
    const operation = videoRoute.exec(path)?.[1];
    if (path === "/movie/sessions/new" || operation === "end-upload") {
      return res.end(JSON.stringify({ status: "200", session }));
    }

    if (operation === "begin-upload") {
      const url = `http://${localHost}:${req.socket.localPort}${uploadPath}`;
      return res.end(JSON.stringify({ status: "200", url }));
    }
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ status: "404" }));
}

async function saveMovie(req: IncomingMessage, res: ServerResponse) {
  if (req.headers["content-type"] !== "video/mp4") {
    req.resume();
    res.statusCode = 415;
    return res.end();
  }

  const timestamp = new Date().toISOString().replace(/[-:Z]/g, "").replace(/[T.]/g, "_");
  const moviePath = join(recordingsDir, `${timestamp}.mp4`);
  const partialPath = `${moviePath}.part`;
  let ownsPartial = false;

  try {
    await mkdir(recordingsDir, { recursive: true });
    const output = createWriteStream(partialPath, { flags: "wx" });
    output.once("open", () => {
      ownsPartial = true;
    });
    await new Promise<void>((resolve, reject) => {
      pipeline(req, output, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    if (output.bytesWritten === 0) {
      throw new Error("Empty IIDX Play Record upload");
    }

    // only expose complete recordings as MP4s
    if (existsSync(moviePath)) {
      throw new Error(`Recording already exists: ${moviePath}`);
    }
    await rename(partialPath, moviePath);
  } catch (err) {
    console.error("IIDX Play Record save failed:", err);

    if (ownsPartial) {
      await rm(partialPath, { force: true }).catch((cleanupError) => {
        console.error("IIDX Play Record cleanup failed:", cleanupError);
      });
    }

    res.statusCode = 500;
  }

  res.end();
}
