import cookies from "#infra/cookies.js";
import {
  ForbiddenError,
  InternalServerError,
  MethodNotAllowedError,
  NotFoundError,
  ServiceError,
  UnauthorizedError,
  ValidationError,
} from "#infra/errors.js";
import session from "#models/session.js";

function onNoMatchHandler(request, response) {
  const publicErrorObject = new MethodNotAllowedError();
  response.status(publicErrorObject.statusCode).json(publicErrorObject);
}

function onErrorHandler(error, request, response) {
  if (error instanceof ServiceError) {
    console.error(error);
    return response.status(error.statusCode).json(error);
  }

  if (error instanceof UnauthorizedError) {
    // A session cookie that no longer works is removed from the browser
    response.setHeader("Set-Cookie", cookies.clearSession());
    return response.status(error.statusCode).json(error);
  }

  if (
    error instanceof ValidationError ||
    error instanceof ForbiddenError ||
    error instanceof NotFoundError
  ) {
    return response.status(error.statusCode).json(error);
  }

  const publicErrorObject = new InternalServerError({ cause: error });
  console.error(publicErrorObject);
  response.status(publicErrorObject.statusCode).json(publicErrorObject);
}

async function injectUser(request, response, next) {
  const user = await session.findUserByToken(
    request.cookies[cookies.names.session],
  );
  request.context = { ...request.context, user };
  return next();
}

function requireUser(request, response, next) {
  if (!request.context?.user) {
    throw new UnauthorizedError();
  }

  return next();
}

function requireAdmin(request, response, next) {
  if (!request.context?.user) {
    throw new UnauthorizedError();
  }

  if (request.context.user.role !== "admin") {
    throw new ForbiddenError();
  }

  return next();
}

const controller = {
  errorHandlers: {
    onNoMatch: onNoMatchHandler,
    onError: onErrorHandler,
  },
  injectUser,
  requireUser,
  requireAdmin,
};

export default controller;
