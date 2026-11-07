import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityMetadata, EntitySubscriberInterface, InsertEvent, UpdateEvent } from 'typeorm';
import { AnapathRequest } from '../anapath/entities/anapath-request.entity';
import { NotificationEntity } from '../notification/notification.entity';
import { NotificationsGateway } from './notifications.gateway';

/**
 * Temps réel des écrans : chaque création ou modification d'un examen (statut,
 * résultat, validation…) ou d'une demande en attente (acceptée, refusée) est
 * signalée à tous les postes connectés, qui rechargent leur page sans F5.
 */
@Injectable()
export class MiseAJourSubscriber implements EntitySubscriberInterface {
  constructor(
    @InjectDataSource() dataSource: DataSource,
    private readonly gateway: NotificationsGateway,
  ) {
    dataSource.subscribers.push(this);
  }

  // La cible des métadonnées, et non `instanceof` : une mise à jour par
  // requête (update) ne passe pas d'instance de l'entité.
  private signaler(metadata: EntityMetadata, entite: any) {
    if (metadata.target === AnapathRequest) {
      this.gateway.emitMiseAJour({ type: 'examen', id: entite?.id ?? null, statut: entite?.statut ?? null });
    } else if (metadata.target === NotificationEntity) {
      this.gateway.emitMiseAJour({ type: 'demande', id: entite?.id ?? null });
    }
  }

  afterInsert(event: InsertEvent<any>) {
    this.signaler(event.metadata, event.entity);
  }

  afterUpdate(event: UpdateEvent<any>) {
    this.signaler(event.metadata, event.entity ?? event.databaseEntity);
  }
}
