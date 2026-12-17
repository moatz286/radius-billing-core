# FreeRADIUS for radius-billing-core. Config only: the server is the stock image.
FROM freeradius/freeradius-server:3.2.7

COPY config/ /etc/freeradius/

# Our own sql, sqlcounter and default site replace the stock ones.
RUN ln -sf ../mods-available/sql /etc/freeradius/mods-enabled/sql \
 && ln -sf ../mods-available/sqlcounter /etc/freeradius/mods-enabled/sqlcounter \
 && rm -f /etc/freeradius/sites-enabled/inner-tunnel /etc/freeradius/mods-enabled/eap \
 && ln -sf ../sites-available/default /etc/freeradius/sites-enabled/default

# Local accounting records are not needed: the database is the record.
RUN rm -f /etc/freeradius/mods-enabled/detail /etc/freeradius/mods-enabled/detail.log
