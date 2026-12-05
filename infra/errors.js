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
  constructor({ cause, message } = {}) {
    super(message || "Serviço indisponível no momento.", { cause });
    this.name = "ServiceError";
    this.action = "Verifique se o serviço está disponível.";
    this.statusCode = 503;
  }
}

export class ValidationError extends BaseError {
  constructor({ cause, message, action } = {}) {
    super(message || "Os dados enviados são inválidos.", { cause });
    this.name = "ValidationError";
    this.action = action || "Ajuste os dados enviados e tente novamente.";
    this.statusCode = 400;
  }
}

export class UnauthorizedError extends BaseError {
  constructor({ cause, message, action } = {}) {
    super(message || "Usuário não autenticado.", { cause });
    this.name = "UnauthorizedError";
    this.action = action || "Entre com a sua conta Google da empresa.";
    this.statusCode = 401;
  }
}

export class ForbiddenError extends BaseError {
  constructor({ cause, message, action } = {}) {
    super(message || "Você não tem permissão para executar esta ação.", {
      cause,
    });
    this.name = "ForbiddenError";
    this.action =
      action || "Peça a um administrador o perfil necessário para esta ação.";
    this.statusCode = 403;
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

export class MethodNotAllowedError extends BaseError {
  constructor() {
    super("Método não permitido para este endpoint.");
    this.name = "MethodNotAllowedError";
    this.action =
      "Verifique se o método HTTP enviado é válido para este endpoint.";
    this.statusCode = 405;
  }
}
