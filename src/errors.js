'use strict';

/** Error con mensaje seguro para mostrar al usuario final. */
class AuditError extends Error {
  constructor(code, message, status = 422) {
    super(message);
    this.name = 'AuditError';
    this.code = code;
    this.status = status;
  }
}

module.exports = { AuditError };
