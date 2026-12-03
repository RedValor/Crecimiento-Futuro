'use strict';
const app = require('./src/app');
const push = require('./src/push');
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Crecimiento Futuro escuchando en el puerto ${PORT}`);
  push.iniciarRecordatorios();
});
