import {
  decodeSignedCursor,
  encodeSignedCursor,
  type SignedCursorBoundary,
  type SignedCursorScope,
} from "@skillplane/domain";

export class McpCursorCodec {
  constructor(
    private readonly secret: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (secret.length < 32) {
      throw new Error("MCP cursor secret must contain at least 32 characters");
    }
  }

  encode(scope: SignedCursorScope, boundary: SignedCursorBoundary) {
    return encodeSignedCursor(this.secret, scope, boundary, this.now());
  }

  decode(cursor: string, scope: SignedCursorScope) {
    return decodeSignedCursor(this.secret, cursor, scope, this.now());
  }
}
