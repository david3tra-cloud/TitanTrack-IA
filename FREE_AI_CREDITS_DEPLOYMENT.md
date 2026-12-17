# Créditos Free: despliegue y reversión

## Orden (SQL → frontend → funciones)

1. **SQL:** Revisar la migración `supabase/migrations/20261206000100_free_ai_credits_and_routine_limit.sql` en staging. Verificar allí las políticas, privilegios y triggers existentes de `profiles` y `routines`, las columnas reales y los permisos efectivos de `ai_consume_quota`. Aplicar la migración en el entorno autorizado y comprobar que el trigger de plan permite escrituras administrativas (sin JWT o con `service_role`) pero impide a `authenticated`/`anon` asignarse Pro/Infinity. Validar también las RPC, concurrencia de créditos y límite de rutinas (incluyendo edición de rutina estando en 3) antes del siguiente paso.
2. **Frontend:** Desplegar el frontend antes que las Edge Functions y verificar el saldo, la fecha UTC y los errores 429. `services/aiService.edge.ts` acepta tanto el formato antiguo directo (objeto `Routine` o array `Recommendation[]`) como el nuevo `{ data, credits }`, manteniendo compatibilidad durante la transición.
3. **Funciones:** Configurar `SUPABASE_SERVICE_ROLE_KEY` en el entorno de Edge Functions si no está ya configurado (no se añade ni se cambia ningún secreto desde este árbol local) y desplegar ambas Edge Functions (`groq-routine` y `groq-recommendations`) juntas. Verificar respuestas sintéticas/controladas y que los fallos mensuales reembolsan mientras la cuota diaria permanece consumida.

## Reversión

Revertir primero frontend y Edge Functions a la versión anterior. Después ejecutar manualmente el bloque `Rollback` comentado al final de la migración. El rollback elimina reservas e historial mensual; guardar/exportar esos datos antes si deben conservarse. Los triggers/políticas se eliminan por nombre propio y no se reemplazan políticas anteriores.

## No verificado

No se leyeron políticas RLS, privilegios efectivos, triggers actuales ni estado remoto de Supabase. No se aplicó SQL, no se desplegaron funciones y no se contactó con Groq. El historial local no contiene migraciones de `profiles`/`routines`; el trigger `protect_profile_plan` se incluye como protección defensiva. Confirmar los nombres/definiciones reales y probar la compatibilidad antes del despliegue.
