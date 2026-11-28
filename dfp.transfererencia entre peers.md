# Transferencia entre peers

## Conexión al mismo relay

Sí, dos peers conectados al mismo relay pueden sincronizarse indirectamente. Sin embargo, que compartan relay no significa que este copie automáticamente todos los CoValues de una cuenta entre ellos.

El relay actúa como otro peer de sincronización. Intercambia contenido cuando alguno de los peers anuncia que necesita un CoValue. La sincronización se realiza por `coValue.id` y por estados conocidos (`KnownState`), no mediante una operación única de exportación de toda la cuenta.

El flujo conceptual es:

```text
Peer A -> Relay: conecta y anuncia sus estados conocidos
Peer B -> Relay: conecta y anuncia sus estados conocidos
Peer B -> Relay: LOAD(accountId, estado conocido vacío)
Relay -> Peer A: LOAD(accountId)
Peer A -> Relay: NEW_CONTENT(account)
Relay -> Peer B: NEW_CONTENT(account)
Peer B: procesa la cuenta y descubre IDs referenciados
Peer B -> Relay: LOAD(childCoValueId)
Relay -> Peer A: LOAD(childCoValueId)
Peer A -> Relay: NEW_CONTENT(child)
Relay -> Peer B: NEW_CONTENT(child)
```

Este proceso se repite para todo el grafo alcanzable.

## La cuenta y su grafo

Un `Account` es un CoValue raíz, pero sus datos no tienen por qué estar embebidos en él. Normalmente contiene referencias a otros CoValues:

```text
Account
├── profile -> Profile CoValue
├── root -> Root CoValue
│   ├── projects -> CoList
│   ├── settings -> CoMap
│   └── documents -> CoMap
└── grupos / claves / sesiones
```

Por tanto, copiar o cargar el `Account` no basta. Hay que cargar también cada CoValue referenciado y seguir las referencias que aparezcan en esos CoValues.

## Mensajes de sincronización

El protocolo utiliza principalmente estos mensajes:

- `load`: solicita un CoValue indicando el estado conocido del peer solicitante.
- `known`: informa de las sesiones o transacciones que conoce un peer.
- `newContent`: envía las transacciones que faltan.
- `done`: indica que terminó el envío correspondiente.

El flujo de `SyncManager.handleLoad` es, en esencia:

1. Guarda el estado conocido enviado por el peer.
2. Obtiene el CoValue local.
3. Si está disponible en memoria, envía inmediatamente el contenido nuevo.
4. Si no está en memoria, lo busca en el almacenamiento.
5. Si tampoco está disponible localmente, intenta cargarlo desde otros peers.
6. Compara los `knownState`.
7. Envía solo las transacciones que faltan, o responde con `known` si el otro peer ya tiene todo.

La sincronización es incremental y basada en estados, no una copia ciega de todo el contenido.

## Transferir todo el grafo

### Carga recursiva bajo demanda

Es la estrategia natural de Jazz:

1. El peer B conoce el `accountId` de A.
2. B solicita ese Account al relay con un estado conocido vacío.
3. B procesa el Account.
4. Al encontrar referencias, solicita `profile`, `root`, grupos y otros CoValues.
5. Cada CoValue cargado puede revelar nuevas referencias.
6. B continúa hasta que no quedan referencias pendientes.

El pseudocódigo conceptual sería:

```ts
async function loadAccountGraph(accountId: RawCoID) {
  const pending = [accountId];
  const seen = new Set<RawCoID>();

  while (pending.length > 0) {
    const id = pending.pop()!;

    if (seen.has(id)) continue;
    seen.add(id);

    const coValue = await localNode.loadCoValue(id);

    for (const referencedId of extractCoValueReferences(coValue)) {
      if (!seen.has(referencedId)) {
        pending.push(referencedId);
      }
    }
  }
}
```

En la implementación real, `loadCoValue(id)` debe utilizar las APIs normales de Jazz para provocar el mensaje `load` a través del `SyncManager`. No conviene recorrer estructuras internas ni insertar transacciones directamente en la base de datos.

Esta estrategia:

- no transfiere datos que B nunca necesita;
- respeta el modelo normal de sincronización;
- puede detenerse ante un CoValue no autorizado;
- permite sincronización incremental;
- funciona con grafos cíclicos si se mantiene un conjunto `seen`.

### Esperar a la sincronización de los CoValues conocidos

Si el peer A ya tiene cargados los CoValues del grafo, puede esperar a que estén sincronizados con el relay mediante:

```ts
await syncManager.waitForAllCoValuesSync();
```

El método existente `waitForAllCoValuesSync` recorre los CoValues disponibles en el `LocalNode` y espera a que cada uno termine su sincronización.

Tiene una limitación importante: solo cubre los CoValues que ya conoce el `LocalNode`. No descubre automáticamente todos los CoValues referenciados pero aún no cargados.

Por eso, para transferir todo el grafo primero hay que recorrerlo o materializarlo, y después esperar a que se sincronice:

```ts
const graphIds = await discoverReachableCoValues(accountId);

for (const id of graphIds) {
  await localNode.loadCoValue(id);
}

await syncManager.waitForAllCoValuesSync();
```

No es imprescindible que A sincronice todo antes de que B empiece. El relay puede servir cada CoValue conforme A lo tenga disponible.

## Descubrir las referencias

El `Account` no es necesariamente un índice universal de todos los CoValues que pertenecen a una cuenta.

Hay que distinguir entre:

### Grafo alcanzable

Todos los CoValues que pueden descubrirse siguiendo referencias desde:

```text
accountId
-> account.profile
-> account.root
-> campos anidados
-> listas, mapas, streams, textos y grupos
```

Este suele ser el significado práctico de “el grafo completo”.

### Todos los CoValues almacenados localmente

El almacenamiento local puede incluir:

- CoValues de otras cuentas.
- CoValues cargados temporalmente.
- CoValues históricos.
- CoValues que ya no son alcanzables desde el Account actual.
- CoValues compartidos por varios grafos.

No hay que asumir que `localNode.allCoValues()` representa exactamente el grafo de una cuenta. Es una colección local de CoValues conocidos, no necesariamente el cierre transitivo desde un root concreto.

## Autorización

Conocer el `accountId` no concede automáticamente acceso a todo su grafo.

Para cada CoValue, B necesita las claves adecuadas. Si un CoValue pertenece a un grupo privado y B no tiene un rol que permita leerlo:

- A puede recibir la solicitud del CoValue.
- El relay puede transportarla.
- B no podrá descifrar o validar el contenido.
- El resultado debe tratarse como inaccesible o no autorizado.

Si se quiere transferir el grafo completo a otro usuario, primero hay que compartir con ese usuario el Account o los grupos correspondientes, incluidos los grupos padre y los grupos de los CoValues anidados.

El relay no necesita descifrar el contenido. Puede transportar datos que no puede interpretar.

## Tres casos distintos

### Replicar los datos a otro dispositivo del mismo usuario

El segundo peer debe autenticarse como la misma cuenta o disponer de las credenciales necesarias. Después puede solicitar el Account y recorrer el grafo.

Esto es una recuperación o sincronización de datos.

### Compartir el grafo con otro usuario

No se debe transferir el `Account` controlado ni sus secretos privados. Lo correcto es:

1. Crear una invitación o compartir el grupo.
2. Dar al segundo usuario el rol adecuado.
3. Hacer que el segundo peer cargue el CoValue raíz compartido.
4. Recorrer desde ese root las referencias autorizadas.

El Account original sigue perteneciendo al usuario original.

### Clonar el grafo en otra cuenta

Esto no es sincronización normal. Es una operación de importación o exportación:

- leer el grafo completo;
- crear nuevos CoValues;
- copiar los valores;
- reconstruir referencias;
- decidir los nuevos permisos y propietarios.

Los IDs, firmas, sesiones y claves no deberían copiarse sin más, porque forman parte de la identidad y del historial CRDT del CoValue original.

## Protocolo explícito de sincronización completa

Si se quisiera una operación explícita de este tipo, podría diseñarse así:

```text
1. B -> relay:
   FULL_GRAPH_REQUEST(accountId)

2. Relay -> A:
   FULL_GRAPH_REQUEST(accountId)

3. A:
   - descubre el cierre transitivo de CoValues
   - filtra los que B puede leer
   - envía una lista de IDs raíz o todos los IDs

4. B:
   - solicita cada ID con LOAD
   - envía su KnownState por cada CoValue

5. A/relay:
   - responden con NEW_CONTENT incremental

6. B:
   - procesa cada CoValue
   - descubre referencias nuevas
   - solicita IDs aún no vistos

7. B:
   - termina cuando el conjunto pendiente está vacío
   - confirma GRAPH_SYNC_COMPLETE
```

En general no es necesario introducir un mensaje especial `FULL_GRAPH_REQUEST`. El protocolo existente de `load` por CoValue permite implementar este comportamiento encima del sistema actual.

## Consideraciones prácticas

### Ciclos

El grafo puede tener ciclos:

```text
A -> B -> C -> A
```

El descubrimiento debe usar un conjunto `seen` para no procesar dos veces el mismo ID.

### Actualizaciones concurrentes

Que no queden CoValues pendientes no significa que el grafo quede congelado. A puede seguir modificándolo mientras B sincroniza.

La sincronización completa debe definirse como una de estas opciones:

- estado consistente hasta un momento concreto;
- todos los cambios conocidos hasta una versión o estado;
- sincronización continua mientras ambos peers estén conectados.

El protocolo de `KnownState` está diseñado para continuar enviando cambios posteriores.

### Rendimiento

Para grafos grandes conviene:

- recorrer por lotes;
- limitar la concurrencia;
- evitar cargar todos los contenidos en memoria;
- utilizar los estados conocidos para no retransmitir transacciones;
- no enviar CoValues que B no pueda leer;
- priorizar primero los roots visibles para la aplicación.

### Almacenamiento

Si B debe conservar todo el grafo offline, necesita un storage persistente. Si solo mantiene los CoValues en memoria, la transferencia puede repetirse después de reiniciar.

## Resumen

1. Dos peers conectados al mismo relay sí pueden sincronizarse indirectamente.
2. El relay no copia automáticamente todos los CoValues de una cuenta.
3. Hay que solicitar el `Account` y cargar recursivamente todos los CoValues alcanzables desde sus referencias.
4. Cada CoValue se sincroniza mediante `load`, `knownState` y `newContent`.
5. El segundo peer solo puede recibir los CoValues para los que tiene autorización criptográfica.
6. `waitForAllCoValuesSync()` ayuda a esperar la sincronización, pero no descubre por sí solo un grafo que todavía no está cargado.
7. Si se quiere una copia en otra cuenta con nuevos IDs y propietarios, eso es una importación o clonación, no una sincronización normal.
