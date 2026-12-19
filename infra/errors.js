class BaseError extends Error {
  toJSON() {
    return {
      name: this.name,
      message: this.message,
      action: this.action,
      status_code: this.statusCode,
    };
  }
}

export class InternalServerError extends BaseError {
  constructor({ cause } = {}) {
    super("Um erro interno não esperado aconteceu.", { cause });
    this.name = "InternalServerError";
    this.action = "Entre em contato com o suporte.";
    this.statusCode = 500;
  }
}

export class ServiceError extends BaseError {
  constructor({ cause, message, action } = {}) {
    super(message || "Serviço indisponível no momento.", { cause });
    this.name = "ServiceError";
    this.action = action || "Verifique se o serviço está disponível.";
    this.statusCode = 503;
  }
}

export class NotFoundError extends BaseError {
  constructor({ cause, message, action } = {}) {
    super(message || "O recurso pedido não foi encontrado.", { cause });
    this.name = "NotFoundError";
    this.action = action || "Verifique se o endereço e os dados estão certos.";
    this.statusCode = 404;
  }
}

// The external system refused a call or answered in an unexpected shape. Never carries its raw answer.
export class SourceError extends BaseError {
  constructor({ cause, message, action } = {}) {
    super(message || "O sistema de origem não respondeu como esperado.", {
      cause,
    });
    this.name = "SourceError";
    this.action = action || "Tente de novo em alguns minutos.";
    this.statusCode = 502;
  }
}

// The day's limit of one kind of request to the source system is over (models/source-limit.js), so the
// request was not sent. A SourceError, so whatever takes a refusal keeps what it had.
export class SourceLimitError extends SourceError {
  constructor({ cause, message, action } = {}) {
    super({ cause, message, action });
    this.name = "SourceLimitError";
  }
}

export class ValidationError extends BaseError {
  constructor({ cause, message, action } = {}) {
    super(message || "Os dados enviados não são válidos.", { cause });
    this.name = "ValidationError";
    this.action = action || "Confira os dados enviados e tente de novo.";
    this.statusCode = 400;
  }
}

// No session, or one that ended: the person has to log in
export class UnauthorizedError extends BaseError {
  constructor({ cause, message, action } = {}) {
    super(message || "Usuário não autenticado.", { cause });
    this.name = "UnauthorizedError";
    this.action = action || "Faça login e tente de novo.";
    this.statusCode = 401;
  }
}

// Logged in or not, the user lacks the feature the request needs
export class ForbiddenError extends BaseError {
  constructor({ cause, message, action } = {}) {
    super(message || "Você não tem permissão para fazer isto.", { cause });
    this.name = "ForbiddenError";
    this.action = action || "Peça a um administrador a permissão necessária.";
    this.statusCode = 403;
  }
}

// Too many attempts in a short time, from one address or at one email. retryAfterSeconds goes in the
// Retry-After header, not in the body.
export class TooManyRequestsError extends BaseError {
  constructor({ cause, message, action, retryAfterSeconds } = {}) {
    super(message || "Muitas tentativas seguidas.", { cause });
    this.name = "TooManyRequestsError";
    this.action = action || "Espere alguns minutos e tente de novo.";
    this.statusCode = 429;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class MethodNotAllowedError extends BaseError {
  constructor() {
    super("Método não permitido para este endpoint.");
    this.name = "MethodNotAllowedError";
    this.action =
      "Verifique se o método HTTP enviado é válido para este endpoint.";
    this.statusCode = 405;
  }
}
