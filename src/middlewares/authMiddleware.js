'use strict';

const { AppError } = require('./errorHandler');

function expectsJson(req) {
  return (
    req.originalUrl.startsWith('/api/') ||
    (req.headers.accept && req.headers.accept.includes('application/json')) ||
    req.is('application/json')
  );
}

function requireAuth(req, res, next) {
  if (req.user) return next();
  if (expectsJson(req)) {
    return next(
      new AppError('Authentication required', {
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        publicMessage: 'Vui lòng đăng nhập để tiếp tục.',
      })
    );
  }
  return res.redirect('/auth/login');
}

function requireAdmin(req, res, next) {
  if (!req.user) {
    if (expectsJson(req)) {
      return next(
        new AppError('Authentication required', {
          statusCode: 401,
          code: 'AUTH_REQUIRED',
          publicMessage: 'Vui lòng đăng nhập bằng tài khoản quản trị.',
        })
      );
    }
    return res.redirect('/auth/login');
  }

  if (req.user.role !== 'ADMIN') {
    return next(
      new AppError('Admin role required', {
        statusCode: 403,
        code: 'FORBIDDEN_ADMIN_ONLY',
        publicMessage: 'Bạn không có quyền truy cập khu vực quản trị.',
      })
    );
  }

  return next();
}

function requireShipper(req, res, next) {
  if (!req.user) {
    if (expectsJson(req)) {
      return next(
        new AppError('Authentication required', {
          statusCode: 401,
          code: 'AUTH_REQUIRED',
          publicMessage: 'Vui lòng đăng nhập bằng tài khoản Shipper.',
        })
      );
    }
    return res.redirect('/auth/login');
  }

  if (req.user.role !== 'SHIPPER') {
    return next(
      new AppError('Shipper role required', {
        statusCode: 403,
        code: 'FORBIDDEN_SHIPPER_ONLY',
        publicMessage: 'Bạn không có quyền truy cập Cổng Shipper.',
      })
    );
  }

  return next();
}

function requireDriver(req, res, next) {
  if (!req.user) {
    if (expectsJson(req)) {
      return next(
        new AppError('Authentication required', {
          statusCode: 401,
          code: 'AUTH_REQUIRED',
          publicMessage: 'Vui lòng đăng nhập bằng tài khoản Tài xế.',
        })
      );
    }
    return res.redirect('/auth/login');
  }

  if (req.user.role !== 'DRIVER') {
    return next(
      new AppError('Driver role required', {
        statusCode: 403,
        code: 'FORBIDDEN_DRIVER_ONLY',
        publicMessage: 'Bạn không có quyền truy cập Cổng Tài xế.',
      })
    );
  }

  return next();
}

module.exports = Object.freeze({
  requireAuth,
  requireAdmin,
  requireShipper,
  requireDriver,
});
