import { lstat, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeComparablePath } from "../../../shared/platform";
import type { RecoverHelperResult } from "../backend";
import {
  computeRecoverTimeoutMs,
  escapeConcatPath,
  isDurationSignificantlyShort,
  type ProbedMediaInfo,
} from "./args";
import {
  WINDOWS_RECORDING_PARTS_DIR,
  isGenuineDirUnderParent,
  isGenuineRegularFileUnderParent,
  scanWinPartFiles,
  type WindowsPartsMeta,
} from "./parts";

export interface WindowsRecoveryRuntime {
  resolveFfmpegPath(): string | null;
  resolveFfprobePath(): string | null;
  getUnavailableReason(): string;
  probeMedia(
    mediaPath: string,
    options?: { readonly allowZeroDuration?: boolean; readonly countPackets?: boolean },
  ): Promise<ProbedMediaInfo>;
  verifyMediaDecode(
    ffmpegPath: string,
    mediaPath: string,
    expectedDurationMs?: number,
    sizeBytes?: number,
  ): Promise<void>;
  extractPoster(ffmpegPath: string, mediaPath: string, posterPath: string): Promise<void>;
  execCommand(
    binary: string,
    args: readonly string[],
    timeoutMs: number,
  ): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;
}

export async function recoverWindowsRecording(
  runtime: WindowsRecoveryRuntime,
  damagedPath: string,
  outputPath: string,
  posterPath: string,
): Promise<RecoverHelperResult> {
  const ffmpegPath = runtime.resolveFfmpegPath();
  const ffprobePath = runtime.resolveFfprobePath();
  if (!ffmpegPath || !ffprobePath) {
    return { ok: false, recovered: false, reason: runtime.getUnavailableReason() };
  }

  let sourceFiles: string[] = [];
  let hasMissingOrEmptySegments = false;
  let partsMeta: WindowsPartsMeta | null = null;
  try {
    const st = await lstat(damagedPath);
    if (
      st.isFile() &&
      !st.isSymbolicLink() &&
      st.size > 0 &&
      (await isGenuineRegularFileUnderParent(damagedPath))
    ) {
      sourceFiles = [damagedPath];
      const siblingPartsDir = join(dirname(damagedPath), WINDOWS_RECORDING_PARTS_DIR);
      const siblingScan = await scanWinPartFiles(siblingPartsDir);
      partsMeta = siblingScan.meta;
      if (siblingScan.hasMissingOrEmptySegments) {
        hasMissingOrEmptySegments = true;
      }
    } else if (
      st.isDirectory() &&
      !st.isSymbolicLink() &&
      (await isGenuineDirUnderParent(damagedPath))
    ) {
      const scanned = await scanWinPartFiles(damagedPath);
      sourceFiles = scanned.files;
      hasMissingOrEmptySegments = scanned.hasMissingOrEmptySegments;
      partsMeta = scanned.meta;
    }
  } catch {
    // Fall back to win-parts inside the same staging directory
  }

  if (sourceFiles.length === 0) {
    const winPartsDir = join(dirname(damagedPath), WINDOWS_RECORDING_PARTS_DIR);
    if (
      normalizeComparablePath(winPartsDir, process.platform) !==
      normalizeComparablePath(damagedPath, process.platform)
    ) {
      const scanned = await scanWinPartFiles(winPartsDir);
      sourceFiles = scanned.files;
      hasMissingOrEmptySegments = scanned.hasMissingOrEmptySegments;
      partsMeta = scanned.meta;
    }
  }

  if (sourceFiles.length === 0) {
    return { ok: false, recovered: false, reason: "未找到可恢复的录屏分段文件" };
  }

  const workDir = await mkdtemp(join(tmpdir(), "snap-win-recover-"));
  try {
    let recoverOk = false;
    let partial = hasMissingOrEmptySegments || Boolean(partsMeta?.abnormalStop);
    let lastError = "";

    const inspected: Array<{
      readonly path: string;
      readonly sizeBytes: number;
      readonly durationMs?: number;
      readonly videoPackets?: number;
      readonly healthy: boolean;
      readonly info: ProbedMediaInfo | null;
    }> = [];
    let healthyDurationMs = 0;
    let healthyBytes = 0;
    let healthyVideoPackets = 0;
    let allHealthyHavePacketCounts = true;

    for (const file of sourceFiles) {
      const fileSizeBytes = await stat(file)
        .then((st) => (st.isFile() ? st.size : 0))
        .catch(() => 0);
      let probedInfo: ProbedMediaInfo | null = null;
      try {
        // Allow zero/N/A duration during initial probe so damaged segments still preserve
        // their counted source `videoPackets` even if duration metadata is missing/corrupt.
        probedInfo = await runtime.probeMedia(file, {
          countPackets: true,
          allowZeroDuration: true,
        });
        if (probedInfo.durationMs <= 0) {
          throw new Error("无法解析有效的视频时长");
        }
        await runtime.verifyMediaDecode(
          ffmpegPath,
          file,
          probedInfo.durationMs,
          probedInfo.sizeBytes || fileSizeBytes,
        );
        inspected.push({
          path: file,
          sizeBytes: probedInfo.sizeBytes || fileSizeBytes,
          durationMs: probedInfo.durationMs,
          healthy: true,
          info: probedInfo,
        });
        healthyDurationMs += probedInfo.durationMs;
        healthyBytes += probedInfo.sizeBytes || fileSizeBytes;
        if (probedInfo.videoPackets !== undefined) {
          healthyVideoPackets += probedInfo.videoPackets;
        } else {
          allHealthyHavePacketCounts = false;
        }
      } catch (error) {
        inspected.push({
          path: file,
          sizeBytes: probedInfo?.sizeBytes || fileSizeBytes,
          ...(probedInfo && probedInfo.durationMs > 0 ? { durationMs: probedInfo.durationMs } : {}),
          ...(probedInfo?.videoPackets !== undefined && probedInfo.videoPackets > 0
            ? { videoPackets: probedInfo.videoPackets }
            : {}),
          healthy: false,
          info: null,
        });
        if (!lastError && error instanceof Error) {
          lastError = error.message;
        }
      }
    }

    const allHealthy = inspected.length === sourceFiles.length && inspected.every((s) => s.healthy);
    let directCopyAttemptedAndFailed = false;

    if (allHealthy) {
      const directTimeoutMs = computeRecoverTimeoutMs(healthyDurationMs, healthyBytes);
      let directRes: {
        readonly stdout: string;
        readonly stderr: string;
        readonly exitCode: number;
      };
      if (sourceFiles.length === 1) {
        directRes = await runtime.execCommand(
          ffmpegPath,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-xerror",
            "-y",
            "-i",
            sourceFiles[0]!,
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            outputPath,
          ],
          directTimeoutMs,
        );
      } else {
        const concatListPath = join(workDir, "concat.txt");
        const directContent = sourceFiles.map((p) => `file '${escapeConcatPath(p)}'`).join("\n");
        await writeFile(concatListPath, directContent, "utf8");
        directRes = await runtime.execCommand(
          ffmpegPath,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-xerror",
            "-y",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            concatListPath,
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            outputPath,
          ],
          directTimeoutMs,
        );
      }

      if (directRes.exitCode === 0) {
        try {
          const directInfo = await runtime.probeMedia(outputPath, { countPackets: true });
          await runtime.verifyMediaDecode(
            ffmpegPath,
            outputPath,
            directInfo.durationMs,
            directInfo.sizeBytes,
          );
          const durationOk = !isDurationSignificantlyShort(
            directInfo.durationMs,
            healthyDurationMs,
          );
          const packetsOk =
            allHealthyHavePacketCounts &&
            healthyVideoPackets > 0 &&
            directInfo.videoPackets !== undefined &&
            directInfo.videoPackets >= healthyVideoPackets;
          if (durationOk && packetsOk) {
            recoverOk = true;
          } else {
            lastError = "直接拼接后帧数或时长异常缺失，正在尝试逐段恢复";
            await rm(outputPath, { force: true }).catch(() => undefined);
          }
        } catch {
          lastError = "直接拼接结果解码校验失败，正在尝试逐段恢复";
          await rm(outputPath, { force: true }).catch(() => undefined);
        }
      } else {
        lastError = directRes.stderr.trim() || lastError;
      }
      if (!recoverOk) {
        directCopyAttemptedAndFailed = true;
      }
    }

    if (!recoverOk) {
      // Salvage each segment individually so a corrupted or truncated fragment never loses intact segments.
      const salvaged: Array<{
        readonly path: string;
        readonly isTemp: boolean;
        readonly reencoded: boolean;
        readonly info: ProbedMediaInfo;
      }> = [];
      let salvagedDurationMs = 0;
      let salvagedBytes = 0;
      let salvagedVideoPackets = 0;
      let allSalvagedHavePacketCounts = true;
      let hadSegmentDamage = !allHealthy;

      for (let i = 0; i < inspected.length; i += 1) {
        const entry = inspected[i]!;
        if (entry.healthy && entry.info) {
          salvaged.push({
            path: entry.path,
            isTemp: false,
            reencoded: false,
            info: entry.info,
          });
          salvagedDurationMs += entry.info.durationMs;
          salvagedBytes += entry.info.sizeBytes || entry.sizeBytes;
          if (entry.info.videoPackets !== undefined) {
            salvagedVideoPackets += entry.info.videoPackets;
          } else {
            allSalvagedHavePacketCounts = false;
          }
          continue;
        }

        hadSegmentDamage = true;
        const segmentRecoverTimeoutMs = computeRecoverTimeoutMs(entry.durationMs, entry.sizeBytes);
        const fixedCopyPath = join(workDir, `salvaged-copy-${String(i).padStart(3, "0")}.mp4`);
        const copyRes = await runtime.execCommand(
          ffmpegPath,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-err_detect",
            "ignore_err",
            "-i",
            entry.path,
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            fixedCopyPath,
          ],
          segmentRecoverTimeoutMs,
        );
        let segSaved = false;
        if (copyRes.exitCode === 0) {
          try {
            const segProbed = await runtime.probeMedia(fixedCopyPath, { countPackets: true });
            await runtime.verifyMediaDecode(
              ffmpegPath,
              fixedCopyPath,
              segProbed.durationMs,
              segProbed.sizeBytes,
            );
            const salvageDurationOk =
              entry.durationMs === undefined ||
              !isDurationSignificantlyShort(segProbed.durationMs, entry.durationMs);
            const salvagePacketsOk =
              entry.videoPackets !== undefined &&
              entry.videoPackets > 0 &&
              segProbed.videoPackets !== undefined &&
              segProbed.videoPackets >= entry.videoPackets;
            if (!salvageDurationOk || !salvagePacketsOk) {
              throw new Error("受损分段直拷修复后帧数或时长异常缺失");
            }
            salvaged.push({
              path: fixedCopyPath,
              isTemp: true,
              reencoded: false,
              info: segProbed,
            });
            salvagedDurationMs += segProbed.durationMs;
            salvagedBytes += segProbed.sizeBytes;
            salvagedVideoPackets += segProbed.videoPackets;
            segSaved = true;
          } catch {
            await rm(fixedCopyPath, { force: true }).catch(() => undefined);
          }
        }

        if (!segSaved) {
          const fixedReencPath = join(workDir, `salvaged-reenc-${String(i).padStart(3, "0")}.mp4`);
          const reencRes = await runtime.execCommand(
            ffmpegPath,
            [
              "-hide_banner",
              "-loglevel",
              "error",
              "-y",
              "-err_detect",
              "ignore_err",
              "-i",
              entry.path,
              "-c:v",
              "libx264",
              "-preset",
              "ultrafast",
              "-crf",
              "20",
              "-pix_fmt",
              "yuv420p",
              "-c:a",
              "aac",
              "-b:a",
              "128k",
              "-movflags",
              "+faststart",
              fixedReencPath,
            ],
            segmentRecoverTimeoutMs,
          );
          if (reencRes.exitCode === 0) {
            try {
              const segProbed = await runtime.probeMedia(fixedReencPath, { countPackets: true });
              await runtime.verifyMediaDecode(
                ffmpegPath,
                fixedReencPath,
                segProbed.durationMs,
                segProbed.sizeBytes,
              );
              const salvageDurationOk =
                entry.durationMs === undefined ||
                !isDurationSignificantlyShort(segProbed.durationMs, entry.durationMs);
              const salvagePacketsOk =
                entry.videoPackets !== undefined &&
                entry.videoPackets > 0 &&
                segProbed.videoPackets !== undefined &&
                segProbed.videoPackets >= entry.videoPackets;
              if (!salvageDurationOk || !salvagePacketsOk) {
                throw new Error("受损分段重编码修复后帧数或时长异常缺失");
              }
              salvaged.push({
                path: fixedReencPath,
                isTemp: true,
                reencoded: true,
                info: segProbed,
              });
              salvagedDurationMs += segProbed.durationMs;
              salvagedBytes += segProbed.sizeBytes;
              salvagedVideoPackets += segProbed.videoPackets;
            } catch {
              await rm(fixedReencPath, { force: true }).catch(() => undefined);
            }
          }
        }
      }

      partial =
        hasMissingOrEmptySegments ||
        hadSegmentDamage ||
        directCopyAttemptedAndFailed ||
        Boolean(partsMeta?.abnormalStop) ||
        salvaged.length < sourceFiles.length;

      if (salvaged.length === 1) {
        const single = salvaged[0]!;
        if (single.isTemp) {
          await rename(single.path, outputPath);
          recoverOk = true;
        } else {
          const singleTimeoutMs = computeRecoverTimeoutMs(
            single.info.durationMs,
            single.info.sizeBytes,
          );
          // If direct stream-copy wasn't already attempted on this single segment (e.g.
          // multi-segment recording where only one healthy segment remained), try verified
          // stream-copy first before falling back to re-encoding.
          if (!(directCopyAttemptedAndFailed && sourceFiles.length === 1)) {
            const remuxRes = await runtime.execCommand(
              ffmpegPath,
              [
                "-hide_banner",
                "-loglevel",
                "error",
                "-xerror",
                "-y",
                "-i",
                single.path,
                "-c",
                "copy",
                "-movflags",
                "+faststart",
                outputPath,
              ],
              singleTimeoutMs,
            );
            if (remuxRes.exitCode === 0) {
              try {
                const remuxInfo = await runtime.probeMedia(outputPath, { countPackets: true });
                await runtime.verifyMediaDecode(
                  ffmpegPath,
                  outputPath,
                  remuxInfo.durationMs,
                  remuxInfo.sizeBytes,
                );
                const durationOk = !isDurationSignificantlyShort(
                  remuxInfo.durationMs,
                  single.info.durationMs,
                );
                const packetsOk =
                  single.info.videoPackets !== undefined &&
                  single.info.videoPackets > 0 &&
                  remuxInfo.videoPackets !== undefined &&
                  remuxInfo.videoPackets >= single.info.videoPackets;
                if (durationOk && packetsOk) {
                  recoverOk = true;
                } else {
                  lastError = "单段直接封装后帧数或时长异常缺失，正在尝试重编码恢复";
                  await rm(outputPath, { force: true }).catch(() => undefined);
                }
              } catch {
                lastError = "单段直接封装解码校验失败，正在尝试重编码恢复";
                await rm(outputPath, { force: true }).catch(() => undefined);
              }
            } else {
              lastError = remuxRes.stderr.trim() || lastError;
            }
          }

          if (!recoverOk) {
            const singleReencRes = await runtime.execCommand(
              ffmpegPath,
              [
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                single.path,
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "20",
                "-pix_fmt",
                "yuv420p",
                ...(single.info.hasAudio ? ["-c:a", "aac", "-b:a", "128k"] : ["-an"]),
                "-movflags",
                "+faststart",
                outputPath,
              ],
              singleTimeoutMs,
            );
            if (singleReencRes.exitCode === 0) {
              try {
                const reencInfo = await runtime.probeMedia(outputPath, { countPackets: true });
                await runtime.verifyMediaDecode(
                  ffmpegPath,
                  outputPath,
                  reencInfo.durationMs,
                  reencInfo.sizeBytes,
                );
                const durationOk = !isDurationSignificantlyShort(
                  reencInfo.durationMs,
                  single.info.durationMs,
                );
                const packetsOk =
                  single.info.videoPackets !== undefined &&
                  single.info.videoPackets > 0 &&
                  reencInfo.videoPackets !== undefined &&
                  reencInfo.videoPackets >= single.info.videoPackets;
                if (durationOk && packetsOk) {
                  recoverOk = true;
                } else {
                  lastError = "单段重编码恢复后帧数或时长异常缺失";
                  await rm(outputPath, { force: true }).catch(() => undefined);
                }
              } catch {
                lastError = "单段重编码恢复解码校验失败";
                await rm(outputPath, { force: true }).catch(() => undefined);
              }
            } else {
              lastError = singleReencRes.stderr.trim() || lastError;
            }
          }
        }
      } else if (salvaged.length > 1) {
        const multiTimeoutMs = computeRecoverTimeoutMs(salvagedDurationMs, salvagedBytes);
        const canStreamCopyConcat = salvaged.every((s) => !s.reencoded);
        if (canStreamCopyConcat) {
          const salvagedListPath = join(workDir, "salvaged-concat.txt");
          await writeFile(
            salvagedListPath,
            salvaged.map((s) => `file '${escapeConcatPath(s.path)}'`).join("\n"),
            "utf8",
          );
          const concatRes = await runtime.execCommand(
            ffmpegPath,
            [
              "-hide_banner",
              "-loglevel",
              "error",
              "-xerror",
              "-y",
              "-f",
              "concat",
              "-safe",
              "0",
              "-i",
              salvagedListPath,
              "-c",
              "copy",
              "-movflags",
              "+faststart",
              outputPath,
            ],
            multiTimeoutMs,
          );
          if (concatRes.exitCode === 0) {
            try {
              const concatInfo = await runtime.probeMedia(outputPath, { countPackets: true });
              await runtime.verifyMediaDecode(
                ffmpegPath,
                outputPath,
                concatInfo.durationMs,
                concatInfo.sizeBytes,
              );
              const durationOk = !isDurationSignificantlyShort(
                concatInfo.durationMs,
                salvagedDurationMs,
              );
              const packetsOk =
                allSalvagedHavePacketCounts &&
                salvagedVideoPackets > 0 &&
                concatInfo.videoPackets !== undefined &&
                concatInfo.videoPackets >= salvagedVideoPackets;
              if (durationOk && packetsOk) {
                recoverOk = true;
              } else {
                lastError = "逐段恢复拼接后帧数或时长异常缺失";
                await rm(outputPath, { force: true }).catch(() => undefined);
              }
            } catch {
              lastError = "逐段恢复拼接解码校验失败";
              await rm(outputPath, { force: true }).catch(() => undefined);
            }
          } else {
            lastError = concatRes.stderr.trim() || lastError;
          }
        }

        if (!recoverOk) {
          const baseWidth = salvaged[0]!.info.width;
          const baseHeight = salvaged[0]!.info.height;
          const anyHasAudio = salvaged.some((s) => s.info.hasAudio);
          const inputArgs: string[] = [];
          const filterParts: string[] = [];
          const concatInputs: string[] = [];

          for (let i = 0; i < salvaged.length; i += 1) {
            const seg = salvaged[i]!;
            inputArgs.push("-i", seg.path);
            const needsScale = seg.info.width !== baseWidth || seg.info.height !== baseHeight;
            const vOps = needsScale
              ? `scale=${baseWidth}:${baseHeight}:flags=lanczos,setsar=1,setpts=PTS-STARTPTS`
              : "setsar=1,setpts=PTS-STARTPTS";
            filterParts.push(`[${i}:v]${vOps}[rv${i}]`);
            concatInputs.push(`[rv${i}]`);
            if (anyHasAudio) {
              if (seg.info.hasAudio) {
                filterParts.push(
                  `[${i}:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[ra${i}]`,
                );
              } else {
                const durSec = Math.max(0.05, seg.info.durationMs / 1000).toFixed(3);
                filterParts.push(
                  `anullsrc=r=48000:cl=stereo,atrim=0:${durSec},asetpts=PTS-STARTPTS[ra${i}]`,
                );
              }
              concatInputs.push(`[ra${i}]`);
            }
          }

          const concatOut = anyHasAudio ? "[rvout][raout]" : "[rvout]";
          filterParts.push(
            `${concatInputs.join("")}concat=n=${salvaged.length}:v=1:a=${anyHasAudio ? 1 : 0}${concatOut}`,
          );

          const reencConcatArgs: string[] = [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            ...inputArgs,
            "-filter_complex",
            filterParts.join(";"),
            "-map",
            "[rvout]",
            ...(anyHasAudio ? ["-map", "[raout]"] : []),
            "-c:v",
            "libx264",
            "-preset",
            "fast",
            "-crf",
            "20",
            "-pix_fmt",
            "yuv420p",
            ...(anyHasAudio ? ["-c:a", "aac", "-b:a", "128k"] : []),
            "-movflags",
            "+faststart",
            outputPath,
          ];
          const reencConcatRes = await runtime.execCommand(
            ffmpegPath,
            reencConcatArgs,
            multiTimeoutMs,
          );
          if (reencConcatRes.exitCode === 0) {
            try {
              const reencInfo = await runtime.probeMedia(outputPath, { countPackets: true });
              await runtime.verifyMediaDecode(
                ffmpegPath,
                outputPath,
                reencInfo.durationMs,
                reencInfo.sizeBytes,
              );
              const durationOk = !isDurationSignificantlyShort(
                reencInfo.durationMs,
                salvagedDurationMs,
              );
              const packetsOk =
                allSalvagedHavePacketCounts &&
                salvagedVideoPackets > 0 &&
                reencInfo.videoPackets !== undefined &&
                reencInfo.videoPackets >= salvagedVideoPackets;
              if (durationOk && packetsOk) {
                recoverOk = true;
              } else {
                lastError = "逐段重编码拼接后帧数或时长异常缺失";
                await rm(outputPath, { force: true }).catch(() => undefined);
              }
            } catch {
              lastError = "逐段重编码拼接解码校验失败";
              await rm(outputPath, { force: true }).catch(() => undefined);
            }
          } else {
            lastError = reencConcatRes.stderr.trim() || lastError;
          }
        }
      }
    }

    if (!recoverOk) {
      await rm(outputPath, { force: true }).catch(() => undefined);
      return {
        ok: false,
        recovered: false,
        reason: lastError || "ffmpeg 恢复受损录屏失败",
      };
    }

    let info: ProbedMediaInfo;
    try {
      info = await runtime.probeMedia(outputPath);
      await runtime.verifyMediaDecode(ffmpegPath, outputPath, info.durationMs, info.sizeBytes);
    } catch (error) {
      await rm(outputPath, { force: true }).catch(() => undefined);
      return {
        ok: false,
        recovered: false,
        reason: error instanceof Error ? error.message : "恢复后的视频文件校验失败",
      };
    }

    if (
      partsMeta &&
      (partsMeta.abnormalStop ||
        isDurationSignificantlyShort(info.durationMs, partsMeta.expectedDurationMs))
    ) {
      partial = true;
    }

    await runtime.extractPoster(ffmpegPath, outputPath, posterPath);
    return {
      ok: true,
      recovered: true,
      partial,
      hasAudio: info.hasAudio,
      fps: info.fps,
      codec: info.codec,
      durationMs: info.durationMs,
      width: info.width,
      height: info.height,
      sizeBytes: info.sizeBytes,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
