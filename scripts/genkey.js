'use strict';
// Genera una clave de 32 bytes para DATA_KEY. Guárdala en un gestor de secretos: sin ella los datos no se pueden recuperar.
console.log(require('node:crypto').randomBytes(32).toString('hex'));
