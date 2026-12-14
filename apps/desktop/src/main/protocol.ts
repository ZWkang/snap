import { protocol } from "electron";
import {
  ALLOWED_MEDIA_VARIANTS,
  buildWeakEtag,
  createMediaProtocolHandler,
  isAllowedMediaVariant,
  MEDIA_SCHEME,
  parseByteRangeHeader,
  readStreamToWebStream,
  resolveMediaMimeType,
  SessionFrameStore,
  type ByteRangeParseResult,
  type MediaFileResolver,
  type MediaProtocolHandlerOptions,
  type MediaVariant,
  type ParsedByteRange,
  type ReadStreamFactory,
  type StoredFrame,
  type StreamFactoryOptions,
} from "./protocol-core";

export {
  ALLOWED_MEDIA_VARIANTS,
  buildWeakEtag,
  createMediaProtocolHandler,
  isAllowedMediaVariant,
  MEDIA_SCHEME,
  parseByteRangeHeader,
  readStreamToWebStream,
  resolveMediaMimeType,
  SessionFrameStore,
  type ByteRangeParseResult,
  type MediaFileResolver,
  type MediaProtocolHandlerOptions,
  type MediaVariant,
  type ParsedByteRange,
  type ReadStreamFactory,
  type StoredFrame,
  type StreamFactoryOptions,
};

export function registerMediaSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
      },
    },
  ]);
}

export function installMediaProtocol(
  sessionStore: SessionFrameStore,
  libraryStore: MediaFileResolver,
): void {
  protocol.handle(MEDIA_SCHEME, createMediaProtocolHandler(sessionStore, libraryStore));
}
