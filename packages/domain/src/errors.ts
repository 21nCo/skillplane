import { DomainError } from "@skillplane/shared-domain/errors";

export { DomainError, type DomainErrorCode } from "@skillplane/shared-domain/errors";

export class AuthenticationRequiredError extends DomainError {
  constructor() {
    super("AUTHENTICATION_REQUIRED", "Authentication is required", 401);
    this.name = "AuthenticationRequiredError";
  }
}

export class InvalidAuthenticationError extends DomainError {
  constructor() {
    super("AUTH_INVALID", "The supplied credential is invalid", 401);
    this.name = "InvalidAuthenticationError";
  }
}

export class WorkspaceAccessError extends DomainError {
  constructor() {
    super("NOT_FOUND", "Workspace resource was not found", 404);
    this.name = "WorkspaceAccessError";
  }
}

export class AuthorizationError extends DomainError {
  constructor() {
    super(
      "WORKSPACE_FORBIDDEN",
      "This principal is not allowed to perform that action",
      403,
    );
    this.name = "AuthorizationError";
  }
}
