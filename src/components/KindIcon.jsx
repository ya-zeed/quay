import {
  siAdminer, siAndroid, siAngular, siApple, siGoogle, siIos, siCaddy, siClickhouse, siDocker, siMinio, siGrafana, siKeycloak, siLaravel, siMariadb, siMeilisearch, siMongodb, siMqtt, siMysql, siNatsdotio, siNestjs,
  siNginx, siNodedotjs, siOpentelemetry, siPostgresql, siPrometheus, siRabbitmq, siRedis,
} from 'simple-icons';
import { Activity, FileText, Mail, ShieldCheck, Smartphone, Monitor } from 'lucide-react';
import { KINDS } from '../../shared/templates.js';

const BRAND = {
  nestjs: siNestjs, angular: siAngular, node: siNodedotjs, php: siLaravel, postgres: siPostgresql, mysql: siMysql, mariadb: siMariadb, mongo: siMongodb,
  redis: siRedis, mqtt: siMqtt, rabbitmq: siRabbitmq, nats: siNatsdotio, proxy: siCaddy, nginx: siNginx, adminer: siAdminer, pgadmin: siPostgresql,
  minio: siMinio, redisinsight: siRedis, clickhouse: siClickhouse, otelcol: siOpentelemetry, meilisearch: siMeilisearch, grafana: siGrafana, prometheus: siPrometheus, keycloak: siKeycloak, custom: siDocker,
  'apple-server': siApple, 'google-server': siGoogle, iphone: siIos, samsung: siAndroid,
};
const LUCIDE = { 'step-ca': ShieldCheck, nanomdm: Smartphone, mailpit: Mail, gotenberg: FileText, signoz: Activity, windows: Monitor };

export default function KindIcon({ kind, size = 18 }) {
  const color = (KINDS[kind] || KINDS.custom).color;
  const Lucide = LUCIDE[kind];
  if (Lucide) return <Lucide size={size} color={color} strokeWidth={2} aria-hidden="true" />;
  const icon = BRAND[kind] || BRAND.custom;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden="true">
      <path d={icon.path} />
    </svg>
  );
}
