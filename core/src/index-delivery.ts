// Публичный вход ядра для сборки и запуска поставки (Node): список файлов и хешей встроенных плагинов (delivery.json). Только именованные экспорты; перечень сверяет core/test/public-api.test.ts.
export { checkDeliveryFiles, DELIVERY_FILE, readDelivery, verifyDelivery, verifyDeliverySignature, writeDelivery } from './delivery.ts';

export type { DeliveryCheckOptions, DeliveryManifest, DeliverySignature, DeliverySignatureRecord, WriteDeliveryOptions } from './delivery.ts';
